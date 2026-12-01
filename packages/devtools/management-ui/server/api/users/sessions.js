import express from 'express'
import crypto from 'crypto'
import { wsHandler } from '../../websocket/handler.js'

const router = express.Router()

const sessions = new Map()
const sessionsByUser = new Map()

const SESSION_DURATION = 3600000 // 1 hour
const MAX_SESSIONS_PER_USER = 5

router.post('/create', async (req, res) => {
    const { userId, metadata = {} } = req.body
    
    if (!userId) {
        return res.status(400).json({
            error: 'userId is required'
        })
    }
    
    try {
        cleanupUserSessions(userId)
        
        const userSessions = sessionsByUser.get(userId) || []
        if (userSessions.length >= MAX_SESSIONS_PER_USER) {
            const oldestSession = userSessions[0]
            removeSession(oldestSession)
        }
        
        const sessionId = `sess_${crypto.randomBytes(16).toString('hex')}`
        const sessionToken = `token_${crypto.randomBytes(32).toString('hex')}`
        
        const session = {
            id: sessionId,
            userId,
            token: sessionToken,
            createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + SESSION_DURATION).toISOString(),
            lastActivity: new Date().toISOString(),
            metadata,
            active: true,
            activities: []
        }
        
        sessions.set(sessionId, session)
        
        const updatedUserSessions = [...(sessionsByUser.get(userId) || []), sessionId]
        sessionsByUser.set(userId, updatedUserSessions)
        
        wsHandler.broadcast('session:created', {
            sessionId,
            userId,
            timestamp: new Date().toISOString()
        })
        
        res.json({
            status: 'success',
            session: {
                id: session.id,
                token: session.token,
                expiresAt: session.expiresAt
            }
        })
    } catch (error) {
        res.status(500).json({
            error: error.message,
            details: 'Failed to create session'
        })
    }
})

router.get('/:sessionId', async (req, res) => {
    const { sessionId } = req.params
    const session = sessions.get(sessionId)
    
    if (!session) {
        return res.status(404).json({
            error: 'Session not found'
        })
    }
    
    if (new Date(session.expiresAt) < new Date()) {
        removeSession(sessionId)
        return res.status(410).json({
            error: 'Session expired'
        })
    }
    
    res.json({
        session: {
            id: session.id,
            userId: session.userId,
            createdAt: session.createdAt,
            expiresAt: session.expiresAt,
            lastActivity: session.lastActivity,
            active: session.active,
            metadata: session.metadata
        }
    })
})

router.get('/user/:userId', async (req, res) => {
    const { userId } = req.params
    
    cleanupUserSessions(userId)
    
    const userSessionIds = sessionsByUser.get(userId) || []
    const userSessions = userSessionIds
        .map(id => sessions.get(id))
        .filter(session => session && new Date(session.expiresAt) > new Date())
        .map(session => ({
            id: session.id,
            createdAt: session.createdAt,
            expiresAt: session.expiresAt,
            lastActivity: session.lastActivity,
            active: session.active,
            metadata: session.metadata
        }))
    
    res.json({
        sessions: userSessions,
        total: userSessions.length
    })
})

router.post('/:sessionId/activity', async (req, res) => {
    const { sessionId } = req.params
    const { action, data = {} } = req.body
    
    const session = sessions.get(sessionId)
    
    if (!session) {
        return res.status(404).json({
            error: 'Session not found'
        })
    }
    
    if (new Date(session.expiresAt) < new Date()) {
        removeSession(sessionId)
        return res.status(410).json({
            error: 'Session expired'
        })
    }
    
    try {
        session.lastActivity = new Date().toISOString()
        
        const activity = {
            id: `act_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
            action,
            data,
            timestamp: new Date().toISOString()
        }
        
        session.activities.push(activity)
        
        if (session.activities.length > 100) {
            session.activities = session.activities.slice(-100)
        }
        
        wsHandler.broadcast('session:activity', {
            sessionId,
            userId: session.userId,
            activity,
            timestamp: new Date().toISOString()
        })
        
        res.json({
            status: 'success',
            activity
        })
    } catch (error) {
        res.status(500).json({
            error: error.message,
            details: 'Failed to track activity'
        })
    }
})

router.post('/:sessionId/refresh', async (req, res) => {
    const { sessionId } = req.params
    const session = sessions.get(sessionId)
    
    if (!session) {
        return res.status(404).json({
            error: 'Session not found'
        })
    }
    
    if (new Date(session.expiresAt) < new Date()) {
        removeSession(sessionId)
        return res.status(410).json({
            error: 'Session expired'
        })
    }
    
    try {
        session.expiresAt = new Date(Date.now() + SESSION_DURATION).toISOString()
        session.lastActivity = new Date().toISOString()
        
        session.token = `token_${crypto.randomBytes(32).toString('hex')}`
        
        res.json({
            status: 'success',
            session: {
                id: session.id,
                token: session.token,
                expiresAt: session.expiresAt
            }
        })
    } catch (error) {
        res.status(500).json({
            error: error.message,
            details: 'Failed to refresh session'
        })
    }
})

router.delete('/:sessionId', async (req, res) => {
    const { sessionId } = req.params
    const session = sessions.get(sessionId)
    
    if (!session) {
        return res.status(404).json({
            error: 'Session not found'
        })
    }
    
    try {
        removeSession(sessionId)
        
        wsHandler.broadcast('session:ended', {
            sessionId,
            userId: session.userId,
            timestamp: new Date().toISOString()
        })
        
        res.json({
            status: 'success',
            message: 'Session ended'
        })
    } catch (error) {
        res.status(500).json({
            error: error.message,
            details: 'Failed to end session'
        })
    }
})

router.get('/', async (req, res) => {
    try {
        cleanupAllSessions()
        
        const activeSessions = Array.from(sessions.values())
            .filter(session => new Date(session.expiresAt) > new Date())
            .map(session => ({
                id: session.id,
                userId: session.userId,
                createdAt: session.createdAt,
                expiresAt: session.expiresAt,
                lastActivity: session.lastActivity,
                active: session.active,
                metadata: session.metadata
            }))
        
        res.json({
            sessions: activeSessions,
            total: activeSessions.length,
            byUser: getSessionCountByUser()
        })
    } catch (error) {
        res.status(500).json({
            error: error.message,
            details: 'Failed to fetch sessions'
        })
    }
})

function removeSession(sessionId) {
    const session = sessions.get(sessionId)
    if (!session) return
    
    sessions.delete(sessionId)
    
    const userSessions = sessionsByUser.get(session.userId) || []
    const filtered = userSessions.filter(id => id !== sessionId)
    if (filtered.length === 0) {
        sessionsByUser.delete(session.userId)
    } else {
        sessionsByUser.set(session.userId, filtered)
    }
}

function cleanupUserSessions(userId) {
    const userSessionIds = sessionsByUser.get(userId) || []
    const now = new Date()
    
    userSessionIds.forEach(sessionId => {
        const session = sessions.get(sessionId)
        if (!session || new Date(session.expiresAt) < now) {
            removeSession(sessionId)
        }
    })
}

function cleanupAllSessions() {
    const now = new Date()
    
    Array.from(sessions.keys()).forEach(sessionId => {
        const session = sessions.get(sessionId)
        if (new Date(session.expiresAt) < now) {
            removeSession(sessionId)
        }
    })
}

function getSessionCountByUser() {
    const counts = {}
    
    sessionsByUser.forEach((sessionIds, userId) => {
        const activeSessions = sessionIds.filter(id => {
            const session = sessions.get(id)
            return session && new Date(session.expiresAt) > new Date()
        })
        
        if (activeSessions.length > 0) {
            counts[userId] = activeSessions.length
        }
    })
    
    return counts
}

setInterval(() => {
    cleanupAllSessions()
}, 300000) // Every 5 minutes

export default router