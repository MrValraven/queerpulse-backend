import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataExportContribution,
  ExportContributor,
} from '../account/data-export-contributor';
import { ConsentRecord } from './entities/consent-record.entity';
import { PolicyAcceptance } from './entities/policy-acceptance.entity';

/**
 * `consent` -> `policyAcceptances`: every revision of the Terms and Community
 * Guidelines the member agreed to, what they had on file before each one, and
 * how it was asked (`policy_acceptance`, append-only).
 */
@ExportContributor({ covers: [PolicyAcceptance] })
export class PolicyAcceptancesExportContributor implements DataExportContribution {
  readonly category = 'consent';
  readonly archiveKey = 'policyAcceptances';

  constructor(
    @InjectRepository(PolicyAcceptance)
    private readonly policyAcceptances: Repository<PolicyAcceptance>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.policyAcceptances.find({
      where: { userId },
      order: { createdAt: 'ASC' },
    });
    return rows.map((acceptance) => ({
      id: acceptance.id,
      termsVersion: acceptance.termsVersion,
      guidelinesVersion: acceptance.guidelinesVersion,
      previousTermsVersion: acceptance.previousTermsVersion,
      previousGuidelinesVersion: acceptance.previousGuidelinesVersion,
      source: acceptance.source,
      createdAt: acceptance.createdAt.toISOString(),
    }));
  }
}

@ExportContributor({ covers: [ConsentRecord] })
export class ConsentExportContributor implements DataExportContribution {
  readonly category = 'consent';
  readonly archiveKey = 'consent';

  constructor(
    @InjectRepository(ConsentRecord)
    private readonly consentRecords: Repository<ConsentRecord>,
  ) {}

  async buildContribution(userId: string): Promise<unknown> {
    const rows = await this.consentRecords.find({
      where: { userId },
      order: { createdAt: 'ASC' },
    });
    return rows.map((consentRecord) => ({
      id: consentRecord.id,
      analytics: consentRecord.analytics,
      monitoring: consentRecord.monitoring,
      policyVersion: consentRecord.policyVersion,
      source: consentRecord.source,
      action: consentRecord.action,
      createdAt: consentRecord.createdAt.toISOString(),
    }));
  }
}
