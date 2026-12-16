// lib/db/models/FileObject.js
// Metadata for ONE stored object. Binary bytes live on disk (see the storage
// provider); this row never holds file contents.
//
// `storageKey` is the on-disk location relative to the data dir. It is
// server-generated and PRIVATE — toMeta() never returns it, and no API response
// exposes a physical path.

import mongoose from "mongoose";

const FILE_STATUS = ["active", "trashed", "purged"];

const fileObjectSchema = new mongoose.Schema(
  {
    // Opaque public id (file_...). The public storage contract — never _id.
    fileId: { type: String, required: true, unique: true },

    projectId: { type: mongoose.Schema.Types.ObjectId, ref: "Project", required: true, index: true },
    // Provenance. An upload comes from EITHER an API key (machine) OR a human
    // dashboard session; uploadedByLabel is a denormalised display string so the
    // file table never has to join to render the "Uploaded By" column.
    uploadedByApiKeyId: { type: mongoose.Schema.Types.ObjectId, ref: "ApiKey", default: null },
    uploadedByUserId: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null },
    uploadedByLabel: { type: String, default: "" },

    originalName: { type: String, required: true, maxlength: 400 },
    // Private: where the bytes are on disk, relative to the data dir.
    storageKey: { type: String, required: true },

    mimeType: { type: String, default: "application/octet-stream" },
    extension: { type: String, default: "" },
    sizeBytes: { type: Number, default: 0 },

    checksumSha256: { type: String, default: "" },

    storageProvider: { type: String, default: "local" },
    status: { type: String, enum: FILE_STATUS, default: "active", index: true },

    // Logical organisation (NOT a physical path).
    folderPath: { type: [String], default: [] },
    tags: { type: [String], default: [] },
    metadata: { type: mongoose.Schema.Types.Mixed, default: {} },

    // Served-bandwidth counters for this object.
    downloads: { type: Number, default: 0 },
    bytesServed: { type: Number, default: 0 },

    trashedAt: { type: Date, default: null },

    // Storage tier, for display and for the mover's queries: "hot" = the SSD the
    // upload landed on, "cold" = the archive HDD. Where the bytes ACTUALLY are is
    // decided by the storage provider looking (lib/storage/localProvider.js), so
    // a stale value here can never make a file unreadable.
    tier: { type: String, enum: ["hot", "cold"], default: "hot", index: true },
    tierMovedAt: { type: Date, default: null },
    // When the file was last downloaded or viewed, recorded at most once a day
    // (lib/tiering.js noteAccess). The mover sends a file to the archive only
    // when it has not been opened for TIER_AFTER_HOURS, and the worker brings a
    // file opened since back to the SSD. null = never opened since recording
    // began (16 Dec 2026), which counts as "not opened".
    lastAccessAt: { type: Date, default: null },
  },
  { timestamps: true, collection: "file_objects" },
);

// Indexes (per the plan): fast per-project listing by recency + status.
fileObjectSchema.index({ projectId: 1, status: 1, createdAt: -1 });
fileObjectSchema.index({ status: 1, tier: 1, lastAccessAt: 1 });   // the mover and bringHome
fileObjectSchema.index({ projectId: 1, status: 1, originalName: 1 });

/** Client-safe metadata. NO storageKey, NO physical path. */
fileObjectSchema.methods.toMeta = function toMeta() {
  return {
    fileId: this.fileId,
    name: this.originalName,
    mimeType: this.mimeType,
    extension: this.extension,
    sizeBytes: this.sizeBytes,
    checksumSha256: this.checksumSha256,
    status: this.status,
    uploadedByLabel: this.uploadedByLabel,
    folderPath: this.folderPath,
    tags: this.tags,
    metadata: this.metadata,
    downloads: this.downloads,
    bytesServed: this.bytesServed,
    createdAt: this.createdAt,
    updatedAt: this.updatedAt,
    trashedAt: this.trashedAt,
    tier: this.tier || "hot",
    tierMovedAt: this.tierMovedAt,
  };
};

export const FILE_STATUSES = FILE_STATUS;
export default mongoose.models.FileObject || mongoose.model("FileObject", fileObjectSchema);
