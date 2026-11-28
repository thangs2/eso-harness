/**
 * M2.1 (ESO-640) — evidence-primitives collector barrel.
 *
 * S1 (pure): `evidence-collector.logic.ts` reduces primitives into one provenance-tagged record,
 * `collector-shadow.logic.ts` compares that record to the host's claim. No I/O either side.
 * S2 (I/O): `evidence-collector.service.ts` reads the store and the consumer's files, hashes them,
 * and ingests exactly one envelope per turn.
 *
 * Re-exported here so S3 imports the module, not three sibling files.
 */
export {
    COLLECTOR_EVENT,
    emit,
    COLLECTOR_SCHEMA_VERSION,
    PROVENANCE_VALUES,
    collectTurnPrimitives,
    resolveUnderRoot,
    tagged,
    turnKeyOf,
} from './evidence-collector.logic.js';
export type {
    ClaimPrimitive,
    CollectorDegradation,
    CollectorDisagreement,
    CollectorInput,
    CollectorRecord,
    HostJevInput,
    ObservationWindowPrimitive,
    PacketItemPrimitive,
    PacketItemStatus,
    PacketPrimitive,
    Provenance,
    ReadClaim,
    ReadObservation,
    ReadPrimitive,
    ReadStatus,
    SettledJev,
    Tagged,
    ToolCallPrimitive,
    Trust,
    TurnKey,
} from './evidence-collector.logic.js';

export {
    DERIVED_LEVELS,
    DISAGREEMENT_CODES,
    compareToClaim,
    derivedLevelOf,
} from './collector-shadow.logic.js';
export type { DerivedLevel, DisagreementCode } from './collector-shadow.logic.js';

export {
    EvidenceCollectorService,
    envelopeEventId,
    hashRead,
} from './evidence-collector.service.js';
export type { CollectTurnOptions, ResolvedRead, TruncationReport } from './evidence-collector.service.js';
