import { logger } from '../logger.js';
import { db, getFromDb } from './wrapper.js';

export function getDonationTicketKey(guildId, channelId) {
    return `guild:${guildId}:donation_ticket:${channelId}`;
}

export function getDonationTicketCounterKey(guildId) {
    return `guild:${guildId}:donation_ticket:counter`;
}

export async function getDonationTicketData(guildId, channelId) {
    if (!db.initialized) {
        await db.initialize();
    }

    const key = getDonationTicketKey(guildId, channelId);
    return await db.get(key);
}

export async function getOpenDonationCountForUser(guildId, userId) {
    try {
        if (!db.initialized) {
            await db.initialize();
        }

        if (db.db?.pool && typeof db.db.isAvailable === 'function' && db.db.isAvailable()) {
            const { pgConfig } = await import('../../config/database/postgres.js');
            const result = await db.db.pool.query(
                `SELECT COUNT(*)::int AS count FROM ${pgConfig.tables.tickets}
                 WHERE guild_id = $1
                   AND data->>'userId' = $2
                   AND data->>'status' = 'open'
                   AND data->>'type' = 'donation'`,
                [guildId, userId],
            );

            return Number(result.rows?.[0]?.count || 0);
        }

        if (typeof db.list === 'function') {
            const ticketKeys = await db.list(`guild:${guildId}:donation_ticket:`);
            let count = 0;

            for (const key of ticketKeys) {
                if (key.endsWith(':counter')) continue;
                const ticket = await getFromDb(key, null);
                if (ticket && ticket.userId === userId && ticket.status === 'open') {
                    count += 1;
                }
            }

            return count;
        }

        return 0;
    } catch (error) {
        logger.error(`Error counting open donation tickets for user ${userId} in guild ${guildId}:`, error);
        return 0;
    }
}

export async function saveDonationTicketData(guildId, channelId, data) {
    if (!db.initialized) {
        await db.initialize();
    }

    const key = getDonationTicketKey(guildId, channelId);
    await db.set(key, { ...data, type: 'donation' });
}

export async function deleteDonationTicketData(guildId, channelId) {
    if (!db.initialized) {
        await db.initialize();
    }

    const key = getDonationTicketKey(guildId, channelId);
    await db.delete(key);
}

export async function getDonationTicketCounter(guildId) {
    if (!db.initialized) {
        await db.initialize();
    }

    const key = getDonationTicketCounterKey(guildId);
    const counter = await db.get(key);
    return counter || 0;
}

export async function incrementDonationTicketCounter(guildId) {
    if (!db.initialized) {
        await db.initialize();
    }

    const key = getDonationTicketCounterKey(guildId);
    const currentCounter = await getDonationTicketCounter(guildId);
    const nextCounter = currentCounter + 1;

    await db.set(key, nextCounter);

    return nextCounter.toString().padStart(3, '0');
}

async function listGuildDonationTickets(guildId) {
    if (!db.initialized) {
        await db.initialize();
    }

    if (db.db?.pool && typeof db.db.isAvailable === 'function' && db.db.isAvailable()) {
        const { pgConfig } = await import('../../config/database/postgres.js');
        const result = await db.db.pool.query(
            `SELECT data FROM ${pgConfig.tables.tickets}
             WHERE guild_id = $1
               AND data->>'type' = 'donation'`,
            [guildId],
        );
        return result.rows.map((row) => row.data).filter(Boolean);
    }

    if (typeof db.list !== 'function') {
        return [];
    }

    const ticketKeys = await db.list(`guild:${guildId}:donation_ticket:`);
    const tickets = [];

    for (const key of ticketKeys) {
        if (key.endsWith(':counter')) continue;
        const ticket = await getFromDb(key, null);
        if (ticket) tickets.push(ticket);
    }

    return tickets;
}

export async function getGuildDonationStats(guildId) {
    try {
        const tickets = await listGuildDonationTickets(guildId);
        let openCount = 0;
        let closedCount = 0;
        let totalCloseMs = 0;
        let closeSamples = 0;
        let feedbackCount = 0;
        let ratingSum = 0;

        for (const ticket of tickets) {
            if (ticket.status === 'open') {
                openCount += 1;
            } else if (ticket.status === 'closed') {
                closedCount += 1;
                if (ticket.createdAt && ticket.closedAt) {
                    const duration = new Date(ticket.closedAt) - new Date(ticket.createdAt);
                    if (Number.isFinite(duration) && duration >= 0) {
                        totalCloseMs += duration;
                        closeSamples += 1;
                    }
                }
            }

            const rating = ticket.feedback?.rating;
            if (rating != null && Number.isFinite(Number(rating))) {
                feedbackCount += 1;
                ratingSum += Number(rating);
            }
        }

        return {
            openCount,
            closedCount,
            avgCloseTimeMs: closeSamples > 0 ? Math.round(totalCloseMs / closeSamples) : null,
            feedbackCount,
            avgRating: feedbackCount > 0 ? Math.round((ratingSum / feedbackCount) * 10) / 10 : null,
        };
    } catch (error) {
        logger.error(`Error computing donation ticket stats for guild ${guildId}:`, error);
        return {
            openCount: 0,
            closedCount: 0,
            avgCloseTimeMs: null,
            feedbackCount: 0,
            avgRating: null,
        };
    }
}
