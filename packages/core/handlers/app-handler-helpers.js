const { createHandler } = require('@friggframework/core');
const { getLogger } = require('../logs');
const { summarizeExpressRequest } = require('../logs/summarize-event');
const { rateLimitedResponse } = require('../core/rate-limited-response');
const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const Boom = require('@hapi/boom');
const serverlessHttp = require('serverless-http');

const log = getLogger('frigg.http');

const isHttpErrorStatus = (statusCode) =>
    Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599;

const toBoom = (err) => {
    if (err.isBoom) return err;
    if (err.isClientSafe === true && isHttpErrorStatus(err.statusCode)) {
        return Boom.boomify(err, { statusCode: err.statusCode });
    }
    return Boom.boomify(err);
};

const keepRawBody = (req, res, buf) => {
    req.rawBody = buf;
};

const createApp = (applyMiddleware) => {
    const app = express();

    // Keep the exact bytes as req.rawBody: signature checks (e.g. HubSpot v3) hash what the sender
    // signed, and re-serializing the parsed body changes spacing and escapes.
    app.use(bodyParser.json({ limit: '10mb', verify: keepRawBody }));
    app.use(bodyParser.urlencoded({ extended: true, verify: keepRawBody }));
    app.use(
        cors({
            origin: '*',
            allowedHeaders: '*',
            methods: '*',
            credentials: true,
        })
    );

    if (applyMiddleware) applyMiddleware(app);

    // The express boundary: send the error response and log it one time.
    app.use((err, req, res, next) => {
        const rateLimited = rateLimitedResponse(err);
        if (rateLimited) {
            log.warn('Request rate limited', {
                eventName: 'frigg.http.request_rate_limited',
                statusCode: rateLimited.statusCode,
                invocation: summarizeExpressRequest(req),
                error: err,
            });
            res.set(rateLimited.headers)
                .status(rateLimited.statusCode)
                .json(rateLimited.body);
            return;
        }

        const boomError = toBoom(err);
        const {
            output: { statusCode = 500 },
        } = boomError;

        if (statusCode >= 500) {
            log.error('Request failed', {
                eventName: 'frigg.http.request_failed',
                statusCode,
                invocation: summarizeExpressRequest(req),
                error: boomError,
            });
            res.status(statusCode).json({ error: 'Internal Server Error' });
        } else {
            // A client error needs no stack; the logger scrubs the reason.
            log.warn('Request rejected', {
                eventName: 'frigg.http.request_rejected',
                statusCode,
                reason: boomError.message,
            });
            res.status(statusCode).json({ error: err.message });
        }
    });

    return app;
};

function createAppHandler(eventName, router, shouldUseDatabase = true) {
    const app = createApp((app) => {
        app.use(router);
    });
    return createHandler({
        eventName,
        method: serverlessHttp(app),
        shouldUseDatabase,
    });
}

module.exports = {
    createApp,
    createAppHandler,
};
