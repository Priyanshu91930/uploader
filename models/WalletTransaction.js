import mongoose from 'mongoose';

const WalletTransactionSchema = new mongoose.Schema(
  {
    userEmail: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    type: {
      type: String,
      enum: ['view_reward', 'download_reward', 'withdrawal_request', 'withdrawal_paid', 'withdrawal_refund'],
      required: true,
      index: true,
    },
    amountUsd: {
      type: Number,
      required: true,
    },
    balanceAfterUsd: {
      type: Number,
      default: null,
    },
    fileId: {
      type: String,
      default: null,
    },
    payoutId: {
      type: String,
      default: null,
    },
    note: {
      type: String,
      default: '',
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
  }
);

WalletTransactionSchema.index({ userEmail: 1, createdAt: -1 });

export default mongoose.models.WalletTransaction ||
  mongoose.model('WalletTransaction', WalletTransactionSchema);
