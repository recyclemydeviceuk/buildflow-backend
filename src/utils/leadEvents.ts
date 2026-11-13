import { EventEmitter } from 'events'

// In-process hook for "a brand-new lead was saved", fired by the Lead model's
// post-save middleware for every creation path (webhooks, manual entry, Exotel,
// ad-platform syncs, Timy). Lives outside the model so listeners such as the
// Kraya sync can subscribe without a circular import back into models/Lead.
//
// Listeners must never throw into the save: they receive the saved document
// and should fire-and-forget any slow work.
export const leadEvents = new EventEmitter()
leadEvents.setMaxListeners(20)

export const LEAD_CREATED = 'lead:created'

// Set on a lead document's $locals before saving to keep that lead out of the
// Kraya sync (bulk imports, so one upload never messages hundreds of people).
export const SKIP_KRAYA_SYNC = 'skipKrayaSync'
