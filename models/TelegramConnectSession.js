import mongoose from 'mongoose';

const TelegramConnectSessionSchema = new mongoose.Schema(
  {
    telegramUserId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    startToken: {
      type: String,
      default: null,
      index: true,
    },
    pendingEmail: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    expiresAt: {
      type: Date,
      default: () => new Date(Date.now() + 5 * 60 * 1000),
      index: { expires: 0 },
    },
  },
  { timestamps: true }
);

export default mongoose.models.TelegramConnectSession ||
  mongoose.model('TelegramConnectSession', TelegramConnectSessionSchema);
