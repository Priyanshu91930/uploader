import mongoose from 'mongoose';

const PayoutRequestSchema = new mongoose.Schema(
  {
    userEmail: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    telegramUserId: {
      type: String,
      default: null,
    },
    amountUsd: {
      type: Number,
      required: true,
      min: 0.5,
    },
    payoutMethod: {
      type: String,
      enum: ['upi', 'paypal'],
      default: 'upi',
    },
    payoutTarget: {
      type: String,
      required: true,
      trim: true,
    },
    status: {
      type: String,
      enum: ['pending', 'approved', 'paid', 'rejected'],
      default: 'pending',
      index: true,
    },
    adminNote: {
      type: String,
      default: '',
    },
    processedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

PayoutRequestSchema.index({ userEmail: 1, createdAt: -1 });

export default mongoose.models.PayoutRequest ||
  mongoose.model('PayoutRequest', PayoutRequestSchema);
