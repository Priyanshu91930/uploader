import mongoose from 'mongoose';

const UserSchema = new mongoose.Schema(
  {
    deviceId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    email: {
      type: String,
      unique: true,
      sparse: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    name: {
      type: String,
      default: '',
      trim: true,
    },
    photo: {
      type: String,
      default: '',
    },
    passwordHash: {
      type: String,
      default: null,
      select: false,
    },
    role: {
      type: String,
      enum: ['user', 'admin'],
      default: 'user',
    },
    tokenValidAfter: {
      type: Date,
      default: null,
    },
    failedLoginAttempts: {
      type: Number,
      default: 0,
    },
    lockUntil: {
      type: Date,
      default: null,
    },
    telegramUserId: {
      type: String,
      default: null,
      index: true,
    },
    telegramUsername: {
      type: String,
      default: null,
    },
    telegramFirstName: {
      type: String,
      default: null,
    },
    telegramConnectedAt: {
      type: Date,
      default: null,
    },
    isTelegramJoined: {
      type: Boolean,
      default: false,
    },
    verifiedAt: {
      type: Date,
      default: null,
    },
    unlockedTags: {
      type: [String],
      default: ['viral'],
    },
    upiId: {
      type: String,
      default: '',
      trim: true,
    },
    paypalEmail: {
      type: String,
      default: '',
      lowercase: true,
      trim: true,
    },
    payoutMethod: {
      type: String,
      enum: ['upi', 'paypal'],
      default: 'upi',
    },
    walletBalanceUsd: {
      type: Number,
      default: 0,
    },
    walletPendingUsd: {
      type: Number,
      default: 0,
    },
    totalEarnedUsd: {
      type: Number,
      default: 0,
    },
    totalWithdrawnUsd: {
      type: Number,
      default: 0,
    },
    lastRewardAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

export default mongoose.models.User || mongoose.model('User', UserSchema);
