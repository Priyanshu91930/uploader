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
  },
  {
    timestamps: true,
  }
);

export default mongoose.models.User || mongoose.model('User', UserSchema);
