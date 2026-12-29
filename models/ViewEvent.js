import mongoose from 'mongoose';

const ViewEventSchema = new mongoose.Schema(
  {
    fileId: {
      type: String,
      required: true,
      index: true,
    },
    eventType: {
      type: String,
      enum: ['view', 'download'],
      default: 'view',
      index: true,
    },
    ipHash: {
      type: String,
      required: true,
      index: true,
    },
    deviceHash: {
      type: String,
      default: null,
      index: true,
    },
    ownerEmail: {
      type: String,
      default: null,
    },
    rewardUsd: {
      type: Number,
      default: 0,
    },
    createdAt: {
      type: Date,
      default: Date.now,
      expires: 60 * 60 * 24, // Auto-expire after 24 hours (1 unique view per IP/device per 24h)
    },
  },
  { timestamps: false }
);

ViewEventSchema.index({ fileId: 1, eventType: 1, ipHash: 1 });
ViewEventSchema.index({ fileId: 1, eventType: 1, deviceHash: 1 });
ViewEventSchema.index({ ipHash: 1, createdAt: -1 });

export default mongoose.models.ViewEvent || mongoose.model('ViewEvent', ViewEventSchema);
