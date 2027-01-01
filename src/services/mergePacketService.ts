import { assertSubmissionRoute } from "./submissionRoute";
import { projectReleaseRows } from "./releaseEntryModel";
import type { RecordKind, SurveySession } from "../types/surveySession";
import type { SubmissionQueueRecord } from "./submissionQueueService";
import { submissionPayload } from "./submissionQueueService";

export const MERGE_PACKET_SCHEMA_VERSION = 1 as const;

export type MergePacketGenerator = {
  uid: string;
  displayName: string;
  email: string;
};

type AnyRecord = Record<string, unknown>;

export type MergePacket = {
  packetSchemaVersion: typeof MERGE_PACKET_SCHEMA_VERSION;
  packetId: string;
  generatedAt: string;
  generatedBy: MergePacketGenerator;
  source: "Firestore submissions" | "Firestore releaseSubmissions";
  summary: {
    submissionCount: number;
    rowCount: number;
    collectionIds: string[];
    submissionIds: string[];
    firestoreDocumentIds: string[];
  };
  submissions: Array<{
    firestoreDocumentId: string;
    submission: SubmissionQueueRecord["submission"];
  }>;
  rowsToAppend: AnyRecord[];
};

type BuildMergePacketInput = {
  records: SubmissionQueueRecord[];
  generatedBy: MergePacketGenerator;
  now?: Date;
  kind?: RecordKind;
};

function asRecord(value: unknown): AnyRecord {
  return value && typeof value === "object"
    ? (value as AnyRecord)
    : {};
}

function safeTimestamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");

  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    "_",
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join("");
}

function flattenSubmission(
  record: SubmissionQueueRecord,
): AnyRecord[] {
  const submission = record.submission;
  const payload = submissionPayload(submission);
  const location = asRecord(payload.location);
  const survey = asRecord(payload.survey);
  const specimens = Array.isArray(payload.specimens)
    ? payload.specimens.map(asRecord)
    : [];

  if (submission.metadata.specimenFormType === "release_batch" ||
      specimens.some(row => "Release Count" in row || "ReleaseBatchID" in row || "Release Type" in row)) {
    throw new Error("Release records require a separate Release Database publication route.");
  }

  const base: AnyRecord = {
    ...location,
    ...survey,
    SubmissionID: submission.metadata.submissionId,
    CollectionID: submission.metadata.collectionId,
    SubmissionDocumentID: record.documentId,
    SubmittedByUID: submission.metadata.submittedByUid,
    SubmittedByEmail: submission.metadata.submittedByEmail,
    SubmittedByDisplayName:
      submission.metadata.submittedByDisplayName,
    SubmittedAt:
      submission.processing.queuedAt ??
      submission.metadata.createdAt,
    SpecimenFormType:
      submission.metadata.specimenFormType ?? "",
    SubmissionSchemaVersion: submission.schemaVersion,
  };

  if (specimens.length === 0) {
    return [
      {
        ...base,
        SpecimenRowNumber: null,
        ScientificName: null,
        Quantity: 0,
        NoSpecimensObserved: true,
      },
    ];
  }

  return specimens.map((specimen, index) => ({
    ...base,
    ...specimen,
    SubmissionID: submission.metadata.submissionId,
    CollectionID: submission.metadata.collectionId,
    SubmissionDocumentID: record.documentId,
    SpecimenRowNumber: index + 1,
    NoSpecimensObserved: false,
  }));
}

export function buildMergePacket({
  records,
  generatedBy,
  now = new Date(),
  kind = "survey",
}: BuildMergePacketInput): MergePacket {
  if (records.length === 0) {
    throw new Error(
      "Select at least one submission before building a merge packet.",
    );
  }

  const seenDocumentIds = new Set<string>();

  for (const record of records) {
    if (seenDocumentIds.has(record.documentId)) {
      throw new Error(
        `The selected records contain duplicate Firestore document ID ${record.documentId}.`,
      );
    }

    seenDocumentIds.add(record.documentId);
  }

  const rowsToAppend = records.flatMap(record => {
    assertSubmissionRoute(record.submission, kind);
    if (kind === "survey") return flattenSubmission(record);
    const { metadata, payload } = record.submission;
    const session: SurveySession = {
      id: record.documentId, ownerUid: metadata.ownerUid, collectionId: metadata.collectionId,
      recordKind: "release", specimenFormType: "release_batch", currentStep: "submit",
      location: payload.location, survey: payload.survey, specimens: payload.specimens,
      createdAt: metadata.createdAt, updatedAt: metadata.createdAt, version: 1,
    };
    const { rows } = projectReleaseRows(session);
    return rows.map((row, index) => ({
      ...row, Dataset: "BrianReleaseDatabase", "Release Event": "NAIADD_" + record.documentId,
      FlatRowID: "NAIADD_" + record.documentId + "_" + (index + 1),
      TableID: "NAIADD_" + record.documentId + "_" + (index + 1),
      SiteID: session.location!.SiteID, ScientificName: row["Scientific Name"],
      "BOVA Species Code": row.BOVA ?? "", ReleaseDate: row["Release Date"],
      ReleaseLatitude: row["Release Latitude - DS Limit"], ReleaseLongitude: row["Release Longitude - DS Limit"],
      Release_Latitude: row["Release Latitude - DS Limit"], Release_Longitude: row["Release Longitude - DS Limit"],
      SpatialValid: true, SpatialStatus: "Valid",
      SiteName: row["Release Site Location"], Waterbody: row["Release River"],
      LocationDescription: session.location!.LocDescription ?? "", Surveyors: row["Release Crew"],
      Project: row["Affiliated Projects"] ?? "", Taxa: "Mussel",
      SubmissionID: metadata.submissionId, SubmissionDocumentID: record.documentId,
    }));
  });

  return {
    packetSchemaVersion: MERGE_PACKET_SCHEMA_VERSION,
    packetId: `MERGE_${safeTimestamp(now)}_${crypto.randomUUID()}`,
    generatedAt: now.toISOString(),
    generatedBy,
    source: kind === "release" ? "Firestore releaseSubmissions" : "Firestore submissions",
    summary: {
      submissionCount: records.length,
      rowCount: rowsToAppend.length,
      collectionIds: records.map(
        ({ submission }) => submission.metadata.collectionId,
      ),
      submissionIds: records.map(
        ({ submission }) => submission.metadata.submissionId,
      ),
      firestoreDocumentIds: records.map(
        ({ documentId }) => documentId,
      ),
    },
    submissions: records.map((record) => ({
      firestoreDocumentId: record.documentId,
      submission: record.submission,
    })),
    rowsToAppend,
  };
}

export function mergePacketFilename(packet: MergePacket): string {
  const generatedAt = new Date(packet.generatedAt);
  const timestamp = Number.isNaN(generatedAt.getTime())
    ? packet.generatedAt.replace(/[^0-9]/g, "").slice(0, 14)
    : safeTimestamp(generatedAt);

  return `NAIADD_MergePacket_${timestamp}_${packet.summary.submissionCount}_submissions.json`;
}

export function downloadMergePacket(packet: MergePacket): string {
  const filename = mergePacketFilename(packet);
  const blob = new Blob([JSON.stringify(packet, null, 2)], {
    type: "application/json;charset=utf-8",
  });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");

  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";

  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();

  window.setTimeout(() => URL.revokeObjectURL(url), 1000);

  return filename;
}
