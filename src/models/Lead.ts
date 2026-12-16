import mongoose, { Schema, Document, Model } from 'mongoose'
import { LEGACY_MEETING_TYPES, MEETING_TYPES, STORED_DISPOSITIONS } from '../config/constants'
import { LEAD_CREATED, leadEvents } from '../utils/leadEvents'

export interface ILeadStatusNote {
  status: string
  note: string
  createdAt: Date
  createdBy?: mongoose.Types.ObjectId | null
  createdByName?: string | null
}

export interface ILeadDispositionChange {
  from: string
  to: string
  kind: 'change' | 'undo'
  changedAt: Date
  changedBy?: mongoose.Types.ObjectId | null
  changedByName?: string | null
  note?: string | null
}

export interface ILead extends Document {
  name: string
  phone: string
  alternatePhone?: string | null
  email?: string | null
  city: string
  source: string
  disposition: string
  meetingType?: 'Client Place' | 'Office Place' | 'VC' | null
  meetingLocation?: string | null
  failedReason?: string | null
  // Future Lead — the month the customer expects to be ready, as 'YYYY-MM'.
  // Stored as a plain string (not a Date) so it is timezone-proof and sorts
  // lexicographically in the Future Leads tab.
  expectedMonth?: string | null
  // Booking Done fields
  bookingPackage?: string | null
  proposedProjectValue?: string | null
  bookingAmountCollected?: string | null
  bookingDate?: Date | null
  numberOfFloors?: string | null
  assignedArchitect?: string | null
  // Agreement Done fields
  agreementProjectValue?: string | null
  agreementDate?: Date | null
  agreementAmount?: string | null
  totalCollection?: string | null
  owner?: mongoose.Types.ObjectId | null
  ownerName?: string | null
  assignedAt?: Date | null
  budget?: string | null
  plotSize?: string | null
  plotSizeUnit?: string | null
  plotOwned?: boolean | null
  buildType?: string | null
  plotLocation?: string | null
  structure?: string | null
  campaign?: string | null
  campaignId?: string | null
  externalId?: string | null
  company?: string | null
  jobTitle?: string | null
  lastActivity?: Date | null
  lastActivityNote?: string | null
  nextFollowUp?: Date | null
  utmSource?: string | null
  utmMedium?: string | null
  utmCampaign?: string | null
  utmTerm?: string | null
  utmContent?: string | null
  metaLeadId?: string | null
  // Which Meta ad the lead came from (campaign / campaignId hold the campaign).
  metaAdId?: string | null
  metaAdName?: string | null
  metaAdsetId?: string | null
  metaAdsetName?: string | null
  metaFormId?: string | null
  metaFormName?: string | null
  metaPlatform?: string | null
  metaOrganic?: boolean | null
  // When the customer submitted the form, as opposed to when the CRM got it.
  metaCreatedAt?: Date | null
  googleClickId?: string | null
  linkedInLeadId?: string | null
  assignmentAcknowledged?: boolean
  skipCount: number
  isInQueue: boolean
  isDuplicate: boolean
  duplicateOf?: mongoose.Types.ObjectId | null
  tags: string[]
  notes?: string | null
  statusNotes: ILeadStatusNote[]
  // Ordered log of every disposition change. Powers "Undo": the last entry's
  // `from` is where an undo takes the lead back to, and undo pops that entry.
  dispositionHistory: ILeadDispositionChange[]
  websiteFormData?: Record<string, string> | null
  // Kraya AI link — set once the lead exists in Kraya (pushed by us or sent by them).
  krayaLeadId?: number | null
  krayaStage?: string | null
  krayaPipeline?: string | null
  krayaSyncedAt?: Date | null
  krayaSyncError?: string | null
  createdAt: Date
  updatedAt: Date
}

const LeadStatusNoteSchema = new Schema<ILeadStatusNote>(
  {
    status: {
      type: String,
      enum: [...STORED_DISPOSITIONS],
      required: true,
    },
    note: { type: String, required: true, trim: true },
    createdAt: { type: Date, default: Date.now },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    createdByName: { type: String, default: null },
  },
  { _id: true }
)

const LeadDispositionChangeSchema = new Schema<ILeadDispositionChange>(
  {
    from: { type: String, required: true },
    to: { type: String, required: true },
    kind: { type: String, enum: ['change', 'undo'], default: 'change' },
    changedAt: { type: Date, default: Date.now },
    changedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    changedByName: { type: String, default: null },
    note: { type: String, default: null },
  },
  { _id: true }
)

const LeadSchema = new Schema<ILead>(
  {
    name: { type: String, required: true, trim: true },
    phone: { type: String, required: true, trim: true },
    alternatePhone: { type: String, default: null, trim: true },
    email: { type: String, default: null, lowercase: true, trim: true },
    city: { type: String, required: true, trim: true },
    source: { type: String, required: true },
    disposition: {
      type: String,
      enum: [...STORED_DISPOSITIONS],
      default: 'New',
    },
    meetingType: { type: String, enum: [...MEETING_TYPES, ...LEGACY_MEETING_TYPES, null], default: null },
    meetingLocation: { type: String, default: null, trim: true },
    failedReason: { type: String, default: null, trim: true },
    // 'YYYY-MM' — see ILead.expectedMonth
    expectedMonth: { type: String, default: null, trim: true, match: /^\d{4}-(0[1-9]|1[0-2])$/ },
    // Booking Done fields
    bookingPackage: { type: String, default: null, trim: true },
    proposedProjectValue: { type: String, default: null, trim: true },
    bookingAmountCollected: { type: String, default: null, trim: true },
    bookingDate: { type: Date, default: null },
    numberOfFloors: { type: String, default: null, trim: true },
    assignedArchitect: { type: String, default: null, trim: true },
    // Agreement Done fields
    agreementProjectValue: { type: String, default: null, trim: true },
    agreementDate: { type: Date, default: null },
    agreementAmount: { type: String, default: null, trim: true },
    totalCollection: { type: String, default: null, trim: true },
    owner: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    ownerName: { type: String, default: null },
    assignedAt: { type: Date, default: null },
    budget: { type: String, default: null },
    plotSize: { type: String, default: null },
    plotSizeUnit: { type: String, default: null },
    plotOwned: { type: Boolean, default: null },
    buildType: { type: String, default: null },
    plotLocation: { type: String, default: null },
    structure: { type: String, default: null },
    campaign: { type: String, default: null },
    campaignId: { type: String, default: null },
    externalId: { type: String, default: null },
    company: { type: String, default: null },
    jobTitle: { type: String, default: null },
    lastActivity: { type: Date, default: null },
    lastActivityNote: { type: String, default: null },
    nextFollowUp: { type: Date, default: null },
    utmSource: { type: String, default: null },
    utmMedium: { type: String, default: null },
    utmCampaign: { type: String, default: null },
    utmTerm: { type: String, default: null },
    utmContent: { type: String, default: null },
    metaLeadId: { type: String, default: null },
    metaAdId: { type: String, default: null },
    metaAdName: { type: String, default: null },
    metaAdsetId: { type: String, default: null },
    metaAdsetName: { type: String, default: null },
    metaFormId: { type: String, default: null },
    metaFormName: { type: String, default: null },
    metaPlatform: { type: String, default: null },
    metaOrganic: { type: Boolean, default: null },
    metaCreatedAt: { type: Date, default: null },
    googleClickId: { type: String, default: null },
    linkedInLeadId: { type: String, default: null },
    assignmentAcknowledged: { type: Boolean, default: true },
    skipCount: { type: Number, default: 0 },
    isInQueue: { type: Boolean, default: false },
    isDuplicate: { type: Boolean, default: false },
    duplicateOf: { type: Schema.Types.ObjectId, ref: 'Lead', default: null },
    tags: [{ type: String }],
    notes: { type: String, default: null },
    statusNotes: { type: [LeadStatusNoteSchema], default: [] },
    dispositionHistory: { type: [LeadDispositionChangeSchema], default: [] },
    websiteFormData: { type: Schema.Types.Mixed, default: null },
    krayaLeadId: { type: Number, default: null },
    krayaStage: { type: String, default: null, trim: true },
    krayaPipeline: { type: String, default: null, trim: true },
    krayaSyncedAt: { type: Date, default: null },
    krayaSyncError: { type: String, default: null },
  },
  { timestamps: true }
)

LeadSchema.path('createdAt').immutable(false)

LeadSchema.index({ phone: 1 })
LeadSchema.index({ alternatePhone: 1 })
LeadSchema.index({ owner: 1 })
LeadSchema.index({ disposition: 1 })
LeadSchema.index({ source: 1 })
LeadSchema.index({ city: 1 })
LeadSchema.index({ createdAt: -1 })
LeadSchema.index({ isInQueue: 1 })
LeadSchema.index({ owner: 1, disposition: 1 })
LeadSchema.index({ disposition: 1, expectedMonth: 1 })
LeadSchema.index({ name: 'text', phone: 'text', alternatePhone: 'text', email: 'text' })
LeadSchema.index({ krayaLeadId: 1 }, { sparse: true })
LeadSchema.index({ metaLeadId: 1 }, { sparse: true })
LeadSchema.index({ externalId: 1 }, { sparse: true })
LeadSchema.index({ updatedAt: -1 })

// ─────────────────────────────────────────────────────────────────────────
// "Lead created" event for integrations (Kraya). Every creation path goes
// through save() (Lead.create included), so remembering isNew in pre-save and
// emitting in post-save catches them all without touching each call site.
// ─────────────────────────────────────────────────────────────────────────
LeadSchema.pre('save', function (next) {
  this.$locals.wasNew = this.isNew
  next()
})

LeadSchema.post('save', function (doc) {
  if (!doc.$locals.wasNew) return
  doc.$locals.wasNew = false
  try {
    leadEvents.emit(LEAD_CREATED, doc)
  } catch {
    // a listener bug must never fail the save
  }
})

// ─────────────────────────────────────────────────────────────────────────
// Forensic middleware: log every meaningful write to disposition / name /
// lastActivityNote. This gives us a complete audit trail in the server log
// for exactly the fields reps keep reporting as "reverted". Zero perf cost
// unless one of these fields actually changes.
// ─────────────────────────────────────────────────────────────────────────

const WATCHED_FIELDS = ['disposition', 'name', 'lastActivityNote', 'notes'] as const

// Document.save() path — fires when code does `lead.someField = x; await lead.save()`.
LeadSchema.pre('save', function (next) {
  try {
    for (const field of WATCHED_FIELDS) {
      if (this.isModified(field)) {
        // eslint-disable-next-line no-console
        console.log(
          `[Lead watch] save() changed ${field} on ${this._id}:`,
          JSON.stringify({
            to: (this as any)[field],
            isNew: this.isNew,
            // stack trace snippet tells us which file/function triggered this save
            trace: new Error().stack?.split('\n').slice(2, 6).join(' | '),
          })
        )
      }
    }
  } catch {
    // never break saves because of logging
  }
  next()
})

// findOneAndUpdate / updateOne / updateMany path — fires for atomic updates.
// We inspect the update payload and warn if any watched field is being touched.
;(['findOneAndUpdate', 'updateOne', 'updateMany'] as const).forEach((hook) => {
  LeadSchema.pre(hook, function (next) {
    try {
      const update = (this as any).getUpdate?.() || {}
      const $set = update.$set || update
      const touched: string[] = []
      for (const field of WATCHED_FIELDS) {
        if ($set && Object.prototype.hasOwnProperty.call($set, field)) {
          touched.push(field)
        }
      }
      // Also catch aggregation-pipeline updates (an array payload)
      if (Array.isArray(update)) {
        for (const stage of update) {
          if (stage?.$set) {
            for (const field of WATCHED_FIELDS) {
              if (Object.prototype.hasOwnProperty.call(stage.$set, field)) {
                touched.push(`${field} (pipeline)`)
              }
            }
          }
        }
      }
      if (touched.length) {
        // eslint-disable-next-line no-console
        console.log(
          `[Lead watch] ${hook} touched [${touched.join(', ')}] filter=${JSON.stringify(
            (this as any).getFilter?.() || {}
          )}`,
          `\n    trace: ${new Error().stack?.split('\n').slice(2, 6).join(' | ')}`
        )
      }
    } catch {
      // never break writes
    }
    next()
  })
})

export const Lead: Model<ILead> = mongoose.model<ILead>('Lead', LeadSchema)
