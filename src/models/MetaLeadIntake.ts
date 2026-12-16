import mongoose, { Schema, Document, Model } from 'mongoose'

// One row per Meta lead id ever seen, whichever way it reached us. The unique
// leadgenId is what stops a webhook retry and a poll from adding a lead twice.
// No customer details are kept here, only ids and the outcome.

export type MetaIntakeState = 'pending' | 'done' | 'failed'

export type MetaIntakeResult =
  | 'created' // new CRM lead
  | 'linked' // matched a lead a person had already typed in; ad details added
  | 'repeat' // this person is already an older CRM lead; that lead is untouched
  | 'deleted' // a manager deleted this lead before, so it is not brought back
  | 'ignored' // no usable phone number (Meta's test leads look like this)

export interface IMetaLeadIntake extends Document {
  leadgenId: string
  pageId?: string | null
  formId?: string | null
  adId?: string | null
  via: 'webhook' | 'poll' | 'backfill'
  metaCreatedAt?: Date | null
  state: MetaIntakeState
  result?: MetaIntakeResult | null
  lead?: mongoose.Types.ObjectId | null
  attempts: number
  nextAttemptAt: Date
  lockedUntil?: Date | null
  lastError?: string | null
  createdAt: Date
  updatedAt: Date
}

const MetaLeadIntakeSchema = new Schema<IMetaLeadIntake>(
  {
    leadgenId: { type: String, required: true, unique: true },
    pageId: { type: String, default: null },
    formId: { type: String, default: null },
    adId: { type: String, default: null },
    via: { type: String, enum: ['webhook', 'poll', 'backfill'], required: true },
    metaCreatedAt: { type: Date, default: null },
    state: { type: String, enum: ['pending', 'done', 'failed'], default: 'pending' },
    result: { type: String, enum: ['created', 'linked', 'repeat', 'deleted', 'ignored', null], default: null },
    lead: { type: Schema.Types.ObjectId, ref: 'Lead', default: null },
    attempts: { type: Number, default: 0 },
    nextAttemptAt: { type: Date, default: Date.now },
    lockedUntil: { type: Date, default: null },
    lastError: { type: String, default: null },
  },
  { timestamps: true }
)

MetaLeadIntakeSchema.index({ state: 1, nextAttemptAt: 1 })
MetaLeadIntakeSchema.index({ createdAt: -1 })

export const MetaLeadIntake: Model<IMetaLeadIntake> = mongoose.model<IMetaLeadIntake>(
  'MetaLeadIntake',
  MetaLeadIntakeSchema
)
