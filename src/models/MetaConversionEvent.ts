import mongoose, { Schema, Document, Model } from 'mongoose'

// Outbox for the Conversions API: one row per lead and stage. The unique
// eventId means a lead reaching the same stage twice is reported to Meta once.

export type MetaConversionState = 'pending' | 'sent' | 'failed' | 'expired'

export interface IMetaConversionEvent extends Document {
  eventId: string
  lead: mongoose.Types.ObjectId
  stage: string
  eventName: string
  eventTime: Date
  state: MetaConversionState
  matchedBy: string[]
  attempts: number
  nextAttemptAt: Date
  sentAt?: Date | null
  traceId?: string | null
  lastError?: string | null
  createdAt: Date
  updatedAt: Date
}

const MetaConversionEventSchema = new Schema<IMetaConversionEvent>(
  {
    eventId: { type: String, required: true, unique: true },
    lead: { type: Schema.Types.ObjectId, ref: 'Lead', required: true },
    stage: { type: String, required: true },
    eventName: { type: String, required: true },
    eventTime: { type: Date, required: true },
    state: { type: String, enum: ['pending', 'sent', 'failed', 'expired'], default: 'pending' },
    matchedBy: { type: [String], default: [] },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: Date.now },
    sentAt: { type: Date, default: null },
    traceId: { type: String, default: null },
    lastError: { type: String, default: null },
  },
  { timestamps: true }
)

MetaConversionEventSchema.index({ state: 1, nextAttemptAt: 1 })
MetaConversionEventSchema.index({ lead: 1 })
MetaConversionEventSchema.index({ createdAt: -1 })

export const MetaConversionEvent: Model<IMetaConversionEvent> = mongoose.model<IMetaConversionEvent>(
  'MetaConversionEvent',
  MetaConversionEventSchema
)
