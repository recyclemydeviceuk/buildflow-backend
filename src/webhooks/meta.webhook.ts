import { NextFunction, Request, Response } from 'express'
import { metaConfig } from '../config/meta'
import { isSignedByMeta, receiveMetaWebhook, safeEqual } from '../services/metaWebhook.service'
import { logger } from '../utils/logger'

/** One-time check Meta makes when the webhook address is saved. */
export const verifyMetaWebhook = (req: Request, res: Response) => {
  const expected = metaConfig.verifyToken
  const provided = String(req.query['hub.verify_token'] || '')
  if (req.query['hub.mode'] === 'subscribe' && expected && provided && safeEqual(provided, expected)) {
    return res.status(200).type('text/plain').send(String(req.query['hub.challenge'] || ''))
  }
  return res.status(403).json({ success: false, message: 'Verification failed' })
}

export const handleMetaWebhook = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const secret = metaConfig.appSecret
    if (!metaConfig.leadsReady || !secret) {
      return res.status(503).json({ success: false, message: 'Meta lead feed is not configured' })
    }
    if (!isSignedByMeta(req.rawBody, req.get('x-hub-signature-256'), secret)) {
      logger.warn('Meta webhook refused: signature does not match META_APP_SECRET')
      return res.status(401).json({ success: false, message: 'Invalid signature' })
    }
    await receiveMetaWebhook(req.body)
    return res.status(200).send('EVENT_RECEIVED')
  } catch (err) {
    next(err) // non-200 makes Meta send it again
  }
}
