import mongoose from 'mongoose';

const FileSchema = new mongoose.Schema(
  {
    fileId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    fileName: {
      type: String,
      required: true,
      trim: true,
    },
    fileSize: {
      type: Number,
      default: 0,
    },
    mimeType: {
      type: String,
      default: 'application/octet-stream',
    },
    fileType: {
      type: String,
      enum: ['video', 'image', 'document', 'apk', 'zip', 'audio', 'other'],
      default: 'other',
      index: true,
    },
    telegramChannelId: {
      type: String,
      required: true,
    },
    telegramMessageId: {
      type: Number,
      required: true,
      index: true,
    },
    telegramFileId: {
      type: String,
      required: true,
      index: true,
    },
    telegramFileUniqueId: {
      type: String,
      default: '',
      index: true,
    },
    thumbnail: {
      type: String,
      default: null,
    },
    duration: {
      type: Number,
      default: null,
    },
    status: {
      type: String,
      enum: ['active', 'processing', 'failed', 'deleted'],
      default: 'active',
      index: true,
    },
    r2Mirrored: {
      type: Boolean,
      default: false,
      index: true,
    },
    r2Key: {
      type: String,
      default: null,
    },
    r2Url: {
      type: String,
      default: null,
    },
    backupChannelId: {
      type: String,
      default: null,
    },
    backupMessageId: {
      type: Number,
      default: null,
    },
    errorMessage: {
      type: String,
      default: null,
    },
    uploadedByAdminId: {
      type: String,
      default: null,
    },
    ownerEmail: {
      type: String,
      default: null,
      lowercase: true,
      trim: true,
      index: true,
    },
    uploadedByTelegramId: {
      type: String,
      default: null,
      index: true,
    },
    ownerTelegramUsername: {
      type: String,
      default: null,
      trim: true,
    },
    viewsCount: {
      type: Number,
      default: 0,
    },
    qualifiedViews: {
      type: Number,
      default: 0,
    },
    downloadsCount: {
      type: Number,
      default: 0,
    },
    earnedInr: {
      type: Number,
      default: 0,
    },
    earnedUsd: {
      type: Number,
      default: 0,
    },
  },
  {
    timestamps: true,
  }
);

FileSchema.index({ fileName: 'text' });
FileSchema.index({ status: 1, fileType: 1, createdAt: -1 });
FileSchema.index({ ownerEmail: 1, status: 1, createdAt: -1 });
FileSchema.index({ telegramChannelId: 1, telegramMessageId: 1 });

export default mongoose.models.File || mongoose.model('File', FileSchema);
