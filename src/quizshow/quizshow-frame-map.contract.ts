/**
 * Pulse Live (`quizshow`) frame maps: the name lists of every client and
 * server frame on the Pulse Live socket, the payload and success ack of every
 * acked client frame, the payload of the fire-and-forget client frame, and
 * the payload of every server frame the frontend store reads. Type-level
 * checks below fail the build when a list and its map disagree, either way.
 * Pure: it imports only from `./quizshow.contract`.
 * `pnpm run contracts:emit` copies this file to
 * `queerpulse/src/shared/contracts/generated/quizshow/quizshow-frame-map.contract.ts`.
 */
import type {
  QuizshowAckFailure,
  QuizshowAnswerCountFrame,
  QuizshowAnswerHiddenFrame,
  QuizshowAnswerPayload,
  QuizshowAttachRole,
  QuizshowHostLobby,
  QuizshowHostTypedAnswers,
  QuizshowHostVoteOptions,
  QuizshowLobby,
  QuizshowLobbyJoinInput,
  QuizshowMe,
  QuizshowMyAnswer,
  QuizshowMyReveal,
  QuizshowMyScores,
  QuizshowMyVote,
  QuizshowPairedDevice,
  QuizshowPhaseChangeFrame,
  QuizshowPlayerLobby,
  QuizshowPodiumFrame,
  QuizshowReactionId,
  QuizshowReactionsFrame,
  QuizshowRematch,
  QuizshowReveal,
  QuizshowReviewList,
  QuizshowScores,
  QuizshowSessionEnd,
  QuizshowSessionState,
  QuizshowTeamColorKey,
  QuizshowVoteOptions,
  QuizshowWsTransportCode,
} from './quizshow.contract';

/** Every frame a client may send on the Pulse Live socket. */
export const QUIZSHOW_CLIENT_FRAME_NAMES = [
  'quizshow:attach',
  'session:reauth',
  'time:ping',
  'session:ping',
  'lobby:join',
  'lobby:setName',
  'lobby:pickTeam',
  'lobby:createTeam',
  'settings:extraTime',
  'settings:avatar',
  'answer:submit',
  'vote:submit',
  'joker:play',
  'lobby:leave',
  'reaction:send',
  'host:start',
  'host:next',
  'host:spin',
  'host:finishWheel',
  'host:pause',
  'host:resume',
  'host:reveal',
  'host:skip',
  'host:showAnswers',
  'host:addTime',
  'host:hideAnswer',
  'host:pickFavourite',
  'host:removePlayer',
  'host:renameTeam',
  'host:end',
  'host:setScreenMuted',
  'host:acceptAnswer',
  'host:changeCorrectAnswer',
  'host:adjustPoints',
  'host:pairDevice',
  'host:unpairDevice',
  'host:notifyGuests',
  'host:createTeams',
  'host:renamePlayer',
  'host:movePlayer',
  'host:setJoinLock',
  'host:setAutoAdvance',
] as const;
export type QuizshowClientFrameListName =
  (typeof QUIZSHOW_CLIENT_FRAME_NAMES)[number];

/** Every server frame the frontend store reads. `time:pong` and the acked
 *  `time:probe` are answered in the socket layer, and `exception` goes to
 *  the socket's error handling, so none of the three is listed here. */
export const QUIZSHOW_SERVER_FRAME_NAMES = [
  'session:state',
  'lobby:update',
  'me:update',
  'phase:change',
  'answer:count',
  'answer:ack',
  'review:list',
  'vote:options',
  'reveal',
  'reveal:mine',
  'answer:hidden',
  'scores',
  'scores:mine',
  'podium',
  'player:removed',
  'session:end',
  'screen:muted',
  'typed:answers',
  'reactions',
  'devices:update',
  'device:unpaired',
  'session:rematch',
  'session:flags',
] as const;
export type QuizshowServerFrameListName =
  (typeof QUIZSHOW_SERVER_FRAME_NAMES)[number];

/** The success ack of `quizshow:attach`. */
export interface QuizshowAttachSuccess {
  role: QuizshowAttachRole;
  connectionExpiresAt: number;
}

/** The ack of `session:reauth`. A paired TV's socket has no member
 *  credential to renew, so its reauth acks `quizshow_wrong_role` (contract
 *  4.4). The transport code is `ChatWsErrorCode` of `src/chat/ws-error.ts`
 *  on the backend, the same string union as `QuizshowWsTransportCode`.
 *  Every arm carries the server clock (`serverNow`, epoch milliseconds),
 *  stamped right before the ack leaves, as on the VJ socket. */
export type QuizshowReauthAck =
  | { ok: true; exp: number; serverNow: number }
  | { ok: false; code: QuizshowWsTransportCode; serverNow: number }
  | (QuizshowAckFailure & { serverNow: number });

/** `session:ping` ack (contract 6.6): the server clock and the live phase
 *  id, null when unattached. An unadmitted socket gets no ack at all. */
export interface QuizshowSessionPingAck {
  ok: true;
  serverNow: number;
  phaseId: string | null;
}

/** The success fields of the `session:ping` ack. */
export type QuizshowSessionPingSuccess = Omit<QuizshowSessionPingAck, 'ok'>;

/** `quizshow:attach`. */
export interface QuizshowAttachInput {
  sessionId: string;
  as: QuizshowAttachRole;
  /** A paired helper's ticket on `as: "host"` (contract 4.4). */
  deviceTicket?: string;
}

/** `session:reauth`: a fresh socket ticket for this connection. */
export interface QuizshowReauthInput {
  ticket: string;
}

/** The success fields of the `session:reauth` ack: the new `exp` in epoch
 *  seconds and the server clock in epoch milliseconds. */
export interface QuizshowReauthSuccess {
  exp: number;
  serverNow: number;
}

/** `time:ping`, never acked: the server answers with a `time:pong` frame. */
export interface QuizshowTimePingInput {
  clientSentAt: number;
}

/** The success fields of every lobby and settings frame that changes the
 *  player: the player as the server now holds it. */
export interface QuizshowMeSuccess {
  me: QuizshowMe;
}

/** `lobby:setName`. */
export interface QuizshowSetNameInput {
  screenName: string;
}

/** `lobby:pickTeam`. */
export interface QuizshowPickTeamInput {
  teamId: string;
}

/** `lobby:createTeam`. */
export interface QuizshowCreateTeamInput {
  name: string;
  colorKey: QuizshowTeamColorKey;
}

/** The success fields of the `lobby:createTeam` ack. */
export interface QuizshowCreateTeamSuccess {
  me: QuizshowMe;
  teamId: string;
}

/** `settings:extraTime`. */
export interface QuizshowExtraTimeInput {
  hasExtraTime: boolean;
}

/** `settings:avatar`. */
export interface QuizshowAvatarInput {
  isAvatarShown: boolean;
}

/** `answer:submit`. */
export interface QuizshowAnswerSubmitInput {
  phaseId: string;
  questionId: string;
  payload: QuizshowAnswerPayload;
}

/** The success fields of the `answer:submit` ack. */
export interface QuizshowAnswerSubmitSuccess {
  answer: QuizshowMyAnswer;
  isDuplicate: boolean;
}

/** `vote:submit`. */
export interface QuizshowVoteSubmitInput {
  phaseId: string;
  questionId: string;
  optionId: string;
}

/** The success fields of the `vote:submit` ack. */
export interface QuizshowVoteSubmitSuccess {
  vote: QuizshowMyVote;
  isDuplicate: boolean;
}

/** `joker:play`. */
export interface QuizshowJokerInput {
  roundIndex: number;
}

/** `reaction:send`. */
export interface QuizshowReactionInput {
  reactionId: QuizshowReactionId;
}

/** The success fields of every host command ack. */
export interface QuizshowHostCommandSuccess {
  isNoop: boolean;
}

/** A host command that names the phase it acts on. */
export interface QuizshowPhaseCommandInput {
  phaseId: string;
}

/** `host:next` and `host:end`. */
export interface QuizshowFinishInput {
  phaseId: string;
  shouldCountGame?: boolean;
}

export interface HostPhaseCommand {
  payload: QuizshowPhaseCommandInput;
  success: QuizshowHostCommandSuccess;
}

/**
 * `host:next` and `host:end`: on the podium they can finish the night, and
 * `shouldCountGame` is the host's "Count this game" for an event game fewer
 * than two members played (the server numbers it only with the flag).
 */
export interface HostFinishingCommand {
  payload: QuizshowFinishInput;
  success: QuizshowHostCommandSuccess;
}

export interface HostCommand<Payload> {
  payload: Payload;
  success: QuizshowHostCommandSuccess;
}

/** `host:changeCorrectAnswer`: the new key, choice questions only (contract 4.3). */
export type QuizshowCorrectAnswerChange =
  | { type: 'multiple_choice'; correctIndexes: number[] }
  | { type: 'true_false'; isTrue: boolean };

/** `host:addTime`. */
export interface QuizshowAddTimeInput {
  phaseId: string;
  seconds: number;
  expectedDeadline: number;
}

/** `host:hideAnswer`. */
export interface QuizshowHideAnswerInput {
  answerId: string;
  isHidden: boolean;
}

/** `host:pickFavourite`. */
export interface QuizshowPickFavouriteInput {
  phaseId: string;
  questionId: string;
  optionId: string;
}

/** `host:removePlayer`. */
export interface QuizshowRemovePlayerInput {
  playerId: string;
  /** `canRejoin` missing reads false. */
  canRejoin?: boolean;
}

/** `host:renameTeam`. */
export interface QuizshowRenameTeamInput {
  teamId: string;
  name: string;
}

/** `host:setScreenMuted`. */
export interface QuizshowSetScreenMutedInput {
  isMuted: boolean;
}

/** `host:acceptAnswer`. */
export interface QuizshowAcceptAnswerInput {
  phaseId: string;
  questionId: string;
  normalisedText: string;
}

/** `host:changeCorrectAnswer`. */
export interface QuizshowChangeCorrectAnswerInput {
  phaseId: string;
  questionId: string;
  answer: QuizshowCorrectAnswerChange;
}

/** `host:adjustPoints`. */
export interface QuizshowAdjustPointsInput {
  entrantId: string;
  delta: number;
  requestId: string;
}

/** `host:pairDevice`. */
export interface QuizshowPairDeviceInput {
  pairingCode: string;
}

/** The success fields of the `host:pairDevice` ack. */
export interface QuizshowPairDeviceSuccess {
  isNoop: boolean;
  device: QuizshowPairedDevice;
}

/** `host:unpairDevice`. */
export interface QuizshowUnpairDeviceInput {
  pairingId: string;
}

/** `host:createTeams`. */
export interface QuizshowCreateTeamsInput {
  names: string[];
}

/** The success fields of the `host:createTeams` ack. */
export interface QuizshowCreateTeamsSuccess {
  isNoop: boolean;
  teamIds: string[];
}

/** `host:renamePlayer`. */
export interface QuizshowRenamePlayerInput {
  playerId: string;
  screenName: string;
}

/** `host:movePlayer`. */
export interface QuizshowMovePlayerInput {
  playerId: string;
  teamId: string;
}

/** `host:setJoinLock`. */
export interface QuizshowSetJoinLockInput {
  isLocked: boolean;
}

/** `host:setAutoAdvance`. */
export interface QuizshowSetAutoAdvanceInput {
  isOn: boolean;
}

/** Every acked client frame: the payload a client sends and the success
 *  fields of its ack. */
export interface QuizshowClientFrameMap {
  'quizshow:attach': {
    payload: QuizshowAttachInput;
    success: QuizshowAttachSuccess;
  };
  'session:reauth': {
    payload: QuizshowReauthInput;
    success: QuizshowReauthSuccess;
  };
  'lobby:join': {
    payload: QuizshowLobbyJoinInput;
    success: QuizshowMeSuccess;
  };
  'lobby:setName': {
    payload: QuizshowSetNameInput;
    success: QuizshowMeSuccess;
  };
  'lobby:pickTeam': {
    payload: QuizshowPickTeamInput;
    success: QuizshowMeSuccess;
  };
  'lobby:createTeam': {
    payload: QuizshowCreateTeamInput;
    success: QuizshowCreateTeamSuccess;
  };
  'settings:extraTime': {
    payload: QuizshowExtraTimeInput;
    success: QuizshowMeSuccess;
  };
  'settings:avatar': {
    payload: QuizshowAvatarInput;
    success: QuizshowMeSuccess;
  };
  'answer:submit': {
    payload: QuizshowAnswerSubmitInput;
    success: QuizshowAnswerSubmitSuccess;
  };
  'vote:submit': {
    payload: QuizshowVoteSubmitInput;
    success: QuizshowVoteSubmitSuccess;
  };
  'joker:play': {
    payload: QuizshowJokerInput;
    success: QuizshowMeSuccess;
  };
  'lobby:leave': {
    payload: Record<string, never>;
    success: Record<string, never>;
  };
  'reaction:send': {
    payload: QuizshowReactionInput;
    success: Record<string, never>;
  };
  /** Any role, attached or not; an unadmitted socket gets no ack (contract 4.2). */
  'session:ping': {
    payload: Record<string, never>;
    success: QuizshowSessionPingSuccess;
  };
  'host:start': HostPhaseCommand;
  'host:next': HostFinishingCommand;
  'host:spin': HostPhaseCommand;
  'host:finishWheel': HostPhaseCommand;
  'host:pause': HostPhaseCommand;
  'host:resume': HostPhaseCommand;
  'host:reveal': HostPhaseCommand;
  'host:skip': HostPhaseCommand;
  'host:showAnswers': HostPhaseCommand;
  'host:addTime': HostCommand<QuizshowAddTimeInput>;
  'host:hideAnswer': HostCommand<QuizshowHideAnswerInput>;
  'host:pickFavourite': HostCommand<QuizshowPickFavouriteInput>;
  'host:removePlayer': HostCommand<QuizshowRemovePlayerInput>;
  'host:renameTeam': HostCommand<QuizshowRenameTeamInput>;
  'host:end': HostFinishingCommand;
  'host:setScreenMuted': HostCommand<QuizshowSetScreenMutedInput>;
  'host:acceptAnswer': HostCommand<QuizshowAcceptAnswerInput>;
  'host:changeCorrectAnswer': HostCommand<QuizshowChangeCorrectAnswerInput>;
  'host:adjustPoints': HostCommand<QuizshowAdjustPointsInput>;
  'host:pairDevice': {
    payload: QuizshowPairDeviceInput;
    success: QuizshowPairDeviceSuccess;
  };
  'host:unpairDevice': HostCommand<QuizshowUnpairDeviceInput>;
  'host:notifyGuests': HostCommand<Record<string, never>>;
  'host:createTeams': {
    payload: QuizshowCreateTeamsInput;
    success: QuizshowCreateTeamsSuccess;
  };
  'host:renamePlayer': HostCommand<QuizshowRenamePlayerInput>;
  'host:movePlayer': HostCommand<QuizshowMovePlayerInput>;
  'host:setJoinLock': HostCommand<QuizshowSetJoinLockInput>;
  'host:setAutoAdvance': HostCommand<QuizshowSetAutoAdvanceInput>;
}

/** The client frames the server never acks, each to its payload. */
export interface QuizshowUnackedClientFrameMap {
  'time:ping': QuizshowTimePingInput;
}

/** `player:removed`: sent to the removed player's sockets. */
export interface QuizshowPlayerRemovedFrame {
  sessionId: string;
  canRejoin: boolean;
}

/** `session:flags`: the host switches every role sees. */
export interface QuizshowSessionFlagsFrame {
  isJoinLocked: boolean;
  isAutoAdvanceOn: boolean;
}

/** `me:update`: one player's own state, to that player's sockets. */
export interface QuizshowMeUpdateFrame {
  me: QuizshowMe;
}

/** `screen:muted`: the host muted or unmuted the screen's sound. */
export interface QuizshowScreenMutedFrame {
  isMuted: boolean;
}

/** `devices:update`: every pairing the host remote lists, to the hosts. */
export interface QuizshowDevicesUpdateFrame {
  devices: QuizshowPairedDevice[];
}

/** `device:unpaired`: sent to a paired device's socket as its pairing ends. */
export interface QuizshowDeviceUnpairedFrame {
  pairingId: string;
}

/** Every `QUIZSHOW_SERVER_FRAME_NAMES` member to the payload the server sends with it. */
export interface QuizshowServerFrameMap {
  'session:state': QuizshowSessionState;
  /** Screen: the roster. Players: teams and a count only (W2). Hosts: the host lobby. */
  'lobby:update': QuizshowLobby | QuizshowPlayerLobby | QuizshowHostLobby;
  'me:update': QuizshowMeUpdateFrame;
  'phase:change': QuizshowPhaseChangeFrame;
  'answer:count': QuizshowAnswerCountFrame;
  'answer:ack': QuizshowMyAnswer;
  'review:list': QuizshowReviewList;
  'vote:options': QuizshowVoteOptions | QuizshowHostVoteOptions;
  reveal: QuizshowReveal;
  'reveal:mine': QuizshowMyReveal;
  'answer:hidden': QuizshowAnswerHiddenFrame;
  scores: QuizshowScores;
  'scores:mine': QuizshowMyScores;
  podium: QuizshowPodiumFrame;
  'player:removed': QuizshowPlayerRemovedFrame;
  'session:end': QuizshowSessionEnd;
  'screen:muted': QuizshowScreenMutedFrame;
  'typed:answers': QuizshowHostTypedAnswers;
  reactions: QuizshowReactionsFrame;
  'devices:update': QuizshowDevicesUpdateFrame;
  'device:unpaired': QuizshowDeviceUnpairedFrame;
  'session:rematch': QuizshowRematch;
  'session:flags': QuizshowSessionFlagsFrame;
}

/** Accepts `never` alone, so a non-empty name difference fails the build. */
export type QuizshowNever<Value extends never> = Value;

/** Fails the build when `QUIZSHOW_CLIENT_FRAME_NAMES` and the two client
 *  maps disagree: the first slot holds a listed name in neither map, the
 *  second a mapped name off the list. */
export type QuizshowClientFrameMapCoverage = [
  QuizshowNever<
    Exclude<
      QuizshowClientFrameListName,
      keyof QuizshowClientFrameMap | keyof QuizshowUnackedClientFrameMap
    >
  >,
  QuizshowNever<
    Exclude<
      keyof QuizshowClientFrameMap | keyof QuizshowUnackedClientFrameMap,
      QuizshowClientFrameListName
    >
  >,
];

/** Fails the build when `QUIZSHOW_SERVER_FRAME_NAMES` and
 *  `QuizshowServerFrameMap` disagree, either way. */
export type QuizshowServerFrameMapCoverage = [
  QuizshowNever<
    Exclude<QuizshowServerFrameListName, keyof QuizshowServerFrameMap>
  >,
  QuizshowNever<
    Exclude<keyof QuizshowServerFrameMap, QuizshowServerFrameListName>
  >,
];
