import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { codedErrorBody } from '../../common/coded-error';
import {
  assertNoForeignUploadIntroduced,
  assertNoForeignUploadIntroducedForPersona,
} from '../assert-no-foreign-upload';
import { assertPublicPhotoKey } from '../assert-public-photo-key';
import {
  SlotPhotoKind,
  planSlotPhotoAdoption,
  slotPhotoBareKey,
} from '../slot-photo-adoption';
import { isMemberAvatarKey } from '../storage-key';
import { UPLOAD_ERROR_CODE } from '../upload-error-codes';
import type { ImageSlotPolicy } from './image-slot-policy';
import { IMAGE_SLOT_STORE, ImageSlotStore } from './image-slot-store';

type SlotValues = readonly (string | null | undefined)[];

/**
 * One write's lifecycle across one or more image slots: accept each value,
 * then commit the save, which discards the copies of a failed save and
 * retires the values a successful save replaced.
 */
export interface ImageSlotWrite {
  /** The value to store for `incoming`. Order: ownership, public photo, unchanged short cut (incoming or its bare key in stored), copy plan. Records copies made; records stored values the accepted value replaces when policy.shouldRetireReplaced. A copy failure discards this write's earlier copies before the error goes on. */
  accept<Value extends string | null | undefined>(
    incoming: Value,
    stored: SlotValues,
    policy: ImageSlotPolicy,
    options?: ImageSlotAcceptOptions,
  ): Promise<Value | string>;
  /** Values the caller computed as replaced by a multi-slot diff (listings), retired after commit under the same gate. */
  retireOnCommit(values: SlotValues, slotKind: SlotPhotoKind): void;
  /** Runs save. accept and retireOnCommit stay open while save runs, so a caller whose stored values are read inside a transaction can accept and register retires inside save and still have the whole transaction (its COMMIT included) covered. On throw: discard copies (store.unreferencedValues then deleteCopy each, best effort, logged by error class only) and rethrow save's own error. On success: retire recorded replaced values whose planSlotPhotoAdoption(value, slotKind).action === 'keep' and that store.unreferencedValues returns, via deleteReplaced, best effort, logged, never throws. A second commit, or accept or retireOnCommit after save settled, throws an Error. */
  commit<Result>(save: () => Promise<Result>): Promise<Result>;
}

/** Extra inputs for one `ImageSlotWrite.accept`. */
export interface ImageSlotAcceptOptions {
  /**
   * Values other slots of the same entity already store. The copy step
   * keeps a value found here as it is, as it keeps one of `stored`; the
   * ownership and public photo checks and the replaced values read
   * `stored` alone. Listings pass every photo the listing holds, so a
   * photo moved between its slots is never copied again, while each slot
   * keeps its own public photo baseline.
   */
  alsoStoredElsewhere?: SlotValues;
}

/** The error class alone: a driver message can quote a key, which names its owner. */
function errorClassOf(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

/**
 * The registry owners of the member avatar keys one write asks about, each
 * read at most once. A key with no registry row reads as undefined.
 */
class MemberKeyOwnerLookup {
  private readonly ownerIdByKey = new Map<string, string | null | undefined>();

  constructor(private readonly store: ImageSlotStore) {}

  async load(storageKeys: readonly string[]): Promise<void> {
    const unreadKeys = storageKeys.filter(
      (storageKey) => !this.ownerIdByKey.has(storageKey),
    );
    if (unreadKeys.length === 0) {
      return;
    }
    const ownerIdByKey = await this.store.ownersOfMemberKeys(unreadKeys);
    for (const storageKey of unreadKeys) {
      this.ownerIdByKey.set(storageKey, ownerIdByKey.get(storageKey));
    }
  }

  ownerOf(storageKey: string): string | null | undefined {
    return this.ownerIdByKey.get(storageKey);
  }
}

/**
 * The checks every slot write runs, in this order: ownership, then the
 * public photo rule. `checkImageSlot` runs the same order for a module that
 * does not import `StorageModule`.
 *
 * Ownership reads the owner of an owner-free member avatar key from the
 * registry through the store (only when the value is one and is not
 * already stored) and hands it to `assertNoForeignUploadIntroduced`, so the
 * answer no longer depends on the in-process owner memo. A key no row names
 * stays refused.
 */
async function runSlotChecks(
  store: ImageSlotStore,
  ownerLookup: MemberKeyOwnerLookup,
  requesterUserId: string,
  incoming: string | null | undefined,
  stored: SlotValues,
  policy: ImageSlotPolicy,
): Promise<void> {
  if (policy.ownership !== 'unchecked' && incoming) {
    const incomingBareKey = slotPhotoBareKey(incoming);
    if (isMemberAvatarKey(incomingBareKey) && !stored.includes(incoming)) {
      await ownerLookup.load([incomingBareKey]);
    }
    const ownershipOptions = {
      ownerOfMemberKey: (storageKey: string) =>
        ownerLookup.ownerOf(slotPhotoBareKey(storageKey)),
    };
    if (policy.ownership === 'persona-co-owner') {
      await assertNoForeignUploadIntroducedForPersona(
        requesterUserId,
        incoming,
        stored,
        (storageKey, userId) => store.isMemberOfKeyPersona(storageKey, userId),
        ownershipOptions,
      );
    } else {
      assertNoForeignUploadIntroduced(
        requesterUserId,
        incoming,
        stored,
        ownershipOptions,
      );
    }
  }
  if (policy.publicPhoto !== 'off') {
    assertPublicPhotoKey(incoming, stored, {
      isCopiedToSlotKind: policy.publicPhoto === 'copied-to-slot-kind',
    });
  }
}

interface ReplacedValueRecord {
  value: string;
  slotKind: SlotPhotoKind | null;
}

class ImageSlotWriteSession implements ImageSlotWrite {
  private readonly ownerLookup: MemberKeyOwnerLookup;
  /** Bare keys of the copies this write made, discarded when it fails. */
  private copiedKeys: string[] = [];
  /** One adoption per incoming value, so a value sent to several slots of
   *  one write is copied once (as listings did). */
  private adoptionByIncoming = new Map<string, Promise<string>>();
  private readonly acceptedBareKeys = new Set<string>();
  private readonly replacedValues: ReplacedValueRecord[] = [];
  /** True from the start of commit, so a second commit is refused. */
  private isCommitting = false;
  /** True once save settled; accept and retireOnCommit are refused after. */
  private isCommitted = false;
  private hasFailed = false;

  constructor(
    private readonly store: ImageSlotStore,
    private readonly logger: Logger,
    private readonly requesterUserId: string,
  ) {
    this.ownerLookup = new MemberKeyOwnerLookup(store);
  }

  async accept<Value extends string | null | undefined>(
    incoming: Value,
    stored: SlotValues,
    policy: ImageSlotPolicy,
    options: ImageSlotAcceptOptions = {},
  ): Promise<Value | string> {
    this.assertOpen('accept');
    try {
      await runSlotChecks(
        this.store,
        this.ownerLookup,
        this.requesterUserId,
        incoming,
        stored,
        policy,
      );
      let acceptedValue: Value | string = incoming;
      if (incoming && policy.copyInto !== null) {
        acceptedValue = await this.adoptOnce(
          incoming,
          [...stored, ...(options.alsoStoredElsewhere ?? [])],
          policy.copyInto,
        );
      }
      if (acceptedValue) {
        this.acceptedBareKeys.add(slotPhotoBareKey(acceptedValue));
      }
      if (policy.shouldRetireReplaced) {
        for (const storedValue of stored) {
          if (storedValue && storedValue !== acceptedValue) {
            this.replacedValues.push({
              value: storedValue,
              slotKind: policy.copyInto,
            });
          }
        }
      }
      return acceptedValue;
    } catch (error) {
      // A refused slot fails the whole write, so the copies made for its
      // earlier slots would stay behind as orphans with their crop rows.
      this.hasFailed = true;
      await this.discardCopies();
      throw error;
    }
  }

  retireOnCommit(values: SlotValues, slotKind: SlotPhotoKind): void {
    this.assertOpen('retireOnCommit');
    for (const value of values) {
      if (value) {
        this.replacedValues.push({ value, slotKind });
      }
    }
  }

  async commit<Result>(save: () => Promise<Result>): Promise<Result> {
    this.assertOpen('commit');
    if (this.isCommitting) {
      throw new Error(
        'ImageSlotWrite.commit was called twice; begin a new write for another save',
      );
    }
    this.isCommitting = true;
    let result: Result;
    try {
      result = await save();
    } catch (error) {
      this.isCommitted = true;
      await this.discardCopies();
      throw error;
    }
    this.isCommitted = true;
    await this.retireReplacedValues();
    return result;
  }

  private assertOpen(operation: string): void {
    if (this.isCommitted) {
      throw new Error(
        `ImageSlotWrite.${operation} was called after commit; begin a new write for another save`,
      );
    }
    if (this.hasFailed) {
      throw new Error(
        `ImageSlotWrite.${operation} was called after a refused accept discarded this write's copies; begin a new write`,
      );
    }
  }

  /**
   * SEC-160: `SlotPhotoKeysService.adoptPhotoKeyForSlot`, step for step,
   * with the copy made through the store and recorded on this write.
   */
  private adoptOnce(
    incoming: string,
    stored: SlotValues,
    slotKind: SlotPhotoKind,
  ): Promise<string> {
    const earlierAdoption = this.adoptionByIncoming.get(incoming);
    if (earlierAdoption) {
      return earlierAdoption;
    }
    const adoption = this.adopt(incoming, stored, slotKind);
    this.adoptionByIncoming.set(incoming, adoption);
    return adoption;
  }

  private async adopt(
    incoming: string,
    stored: SlotValues,
    slotKind: SlotPhotoKind,
  ): Promise<string> {
    if (
      stored.includes(incoming) ||
      stored.includes(slotPhotoBareKey(incoming))
    ) {
      return incoming;
    }
    const plan = planSlotPhotoAdoption(incoming, slotKind);
    if (plan.action === 'keep') {
      return incoming;
    }
    let ownerUserId = plan.ownerUserId;
    if (ownerUserId === null) {
      await this.ownerLookup.load([plan.sourceKey]);
      ownerUserId = this.ownerLookup.ownerOf(plan.sourceKey) ?? null;
    }
    if (ownerUserId === null || ownerUserId !== this.requesterUserId) {
      return incoming;
    }
    const copiedKey = await this.store.copyToSlotKind(
      plan.sourceKey,
      ownerUserId,
      slotKind,
    );
    if (copiedKey === null) {
      throw new NotFoundException(
        codedErrorBody(
          UPLOAD_ERROR_CODE.UPLOAD_NOT_FOUND,
          'The photo chosen from your library is no longer stored',
        ),
      );
    }
    this.copiedKeys.push(copiedKey);
    return `${plan.valuePrefix}${copiedKey}`;
  }

  /**
   * ENG-747: removes the copies this write made, with their crop rows. The
   * reference check runs first, so a save whose commit landed although its
   * promise rejected never loses a photo it shows. Best effort and never
   * throws: the caller's own error is what goes on.
   */
  private async discardCopies(): Promise<void> {
    const copiedKeys = [...new Set(this.copiedKeys)];
    this.copiedKeys = [];
    this.adoptionByIncoming = new Map();
    if (copiedKeys.length === 0) {
      return;
    }
    let deletableKeys: string[];
    try {
      deletableKeys = await this.store.unreferencedValues(copiedKeys);
    } catch (error) {
      this.logger.warn(
        `Checking whether ${copiedKeys.length} photo copy(ies) left by a failed write still show failed (${errorClassOf(error)}); keeping them`,
      );
      return;
    }
    for (const copiedKey of deletableKeys) {
      try {
        await this.store.deleteCopy(copiedKey);
      } catch (error) {
        this.logger.warn(
          `Removing a photo copy left by a failed write failed: ${errorClassOf(error)}`,
        );
      }
    }
  }

  /**
   * ENG-743: after the save committed, deletes each replaced value the slot
   * kind keeps as its own (a library photo of another kind predates copy on
   * write and may still show elsewhere, so it stays for the orphan sweep)
   * and that the reference check finds nothing else holding. A value some
   * slot of this write accepted, in either form, is never retired. Best
   * effort and never throws: the save already committed.
   */
  private async retireReplacedValues(): Promise<void> {
    const candidateValues = new Set<string>();
    for (const { value, slotKind } of this.replacedValues) {
      if (this.acceptedBareKeys.has(slotPhotoBareKey(value))) {
        continue;
      }
      if (
        slotKind === null ||
        planSlotPhotoAdoption(value, slotKind).action === 'keep'
      ) {
        candidateValues.add(value);
      }
    }
    if (candidateValues.size === 0) {
      return;
    }
    let deletableValues: string[];
    try {
      deletableValues = await this.store.unreferencedValues([
        ...candidateValues,
      ]);
    } catch (error) {
      this.logger.warn(
        `Kept ${candidateValues.size} replaced photo(s): the reference check failed (${errorClassOf(error)})`,
      );
      return;
    }
    for (const deletableValue of deletableValues) {
      try {
        await this.store.deleteReplaced(deletableValue);
      } catch (error) {
        this.logger.warn(
          `Deleting a replaced photo failed: ${errorClassOf(error)}`,
        );
      }
    }
  }
}

/**
 * The image slot module: one place that decides what an image slot stores
 * for a value a member sent, by the slot's `ImageSlotPolicy`.
 *
 * `accept` is a single check for a slot that stores the value as sent.
 * `begin` opens a write for a slot that copies or retires: accept each
 * value, then `commit` the save.
 */
@Injectable()
export class ImageSlots {
  private readonly logger = new Logger(ImageSlots.name);

  constructor(
    @Inject(IMAGE_SLOT_STORE) private readonly store: ImageSlotStore,
  ) {}

  /** Single check or single value write with no lifecycle: runs ownership, public photo, copy; never retires. Throws if the policy copies or retires (use begin). */
  async accept<Value extends string | null | undefined>(
    requesterUserId: string,
    incoming: Value,
    stored: SlotValues,
    policy: ImageSlotPolicy,
  ): Promise<Value> {
    if (policy.copyInto !== null || policy.shouldRetireReplaced) {
      throw new Error(
        'ImageSlots.accept was given a policy that copies or retires values; open a write with ImageSlots.begin for it',
      );
    }
    await runSlotChecks(
      this.store,
      new MemberKeyOwnerLookup(this.store),
      requesterUserId,
      incoming,
      stored,
      policy,
    );
    return incoming;
  }

  begin(requesterUserId: string): ImageSlotWrite {
    return new ImageSlotWriteSession(this.store, this.logger, requesterUserId);
  }
}
