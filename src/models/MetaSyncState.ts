import mongoose, { Schema, Document, Model } from 'mongoose'

// Single row remembering how far the lead feed has got, so a restart or an
// outage resumes from the last good poll instead of losing leads.

export interface IMetaSyncState extends Document {
  key: string
  lastPollAt?: Date | null
  lastPollError?: string | null
  lastPollErrorAt?: Date | null
  activeForms?: number | null
  lastWebhookAt?: Date | null
  webhookReadyAt?: Date | null
  webhookError?: string | null
  adDetailsError?: string | null
  lastConversionError?: string | null
}

const MetaSyncStateSchema = new Schema<IMetaSyncState>(
  {
    key: { type: String, required: true, unique: true },
    lastPollAt: { type: Date, default: null },
    lastPollError: { type: String, default: null },
    lastPollErrorAt: { type: Date, default: null },
    activeForms: { type: Number, default: null },
    lastWebhookAt: { type: Date, default: null },
    webhookReadyAt: { type: Date, default: null },
    webhookError: { type: String, default: null },
    adDetailsError: { type: String, default: null },
    lastConversionError: { type: String, default: null },
  },
  { timestamps: true }
)

export const MetaSyncState: Model<IMetaSyncState> = mongoose.model<IMetaSyncState>('MetaSyncState', MetaSyncStateSchema)

const KEY = 'main'

export const readMetaState = async (): Promise<Partial<IMetaSyncState>> =>
  ((await MetaSyncState.findOne({ key: KEY }).lean()) as Partial<IMetaSyncState> | null) || {}

export const patchMetaState = async (
  patch: Partial<Omit<IMetaSyncState, keyof Document | 'key'>>
): Promise<void> => {
  await MetaSyncState.updateOne({ key: KEY }, { $set: patch }, { upsert: true })
}
