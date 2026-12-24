import { z } from 'zod';
import { getCalendarClient } from '../../clients.js';

export function register(server) {
    server.addTool({
        name: 'listCalendars',
        description: 'Lists all Google Calendars accessible to the active account.',
        parameters: z.object({}),
        execute: async () => {
            const calendar = await getCalendarClient();
            const res = await calendar.calendarList.list();
            const items = (res.data.items || []).map((c) => ({
                id: c.id,
                summary: c.summary,
                primary: Boolean(c.primary),
                timeZone: c.timeZone,
                accessRole: c.accessRole,
            }));
            return JSON.stringify({ calendars: items }, null, 2);
        },
    });

    server.addTool({
        name: 'getFreeBusy',
        description: 'Checks free/busy availability across one or more calendars for a given ISO time range.',
        parameters: z.object({
            timeMin: z.string().describe('Start of range in ISO 8601 format (e.g. 2026-12-11T09:00:00Z).'),
            timeMax: z.string().describe('End of range in ISO 8601 format.'),
            calendarIds: z.array(z.string()).optional().describe('Calendar IDs to check (defaults to ["primary"]).'),
        }),
        execute: async (args) => {
            const calendar = await getCalendarClient();
            const ids = (args.calendarIds && args.calendarIds.length > 0) ? args.calendarIds : ['primary'];
            const res = await calendar.freebusy.query({
                requestBody: {
                    timeMin: args.timeMin,
                    timeMax: args.timeMax,
                    items: ids.map((id) => ({ id })),
                },
            });
            return JSON.stringify(res.data.calendars || {}, null, 2);
        },
    });

    server.addTool({
        name: 'respondToEvent',
        description: 'Responds to a Google Calendar event invitation (accepted, declined, or tentative).',
        parameters: z.object({
            eventId: z.string().describe('Google Calendar event ID.'),
            responseStatus: z.enum(['accepted', 'declined', 'tentative']).describe('Your RSVP response.'),
            calendarId: z.string().optional().describe('Calendar ID (defaults to "primary").'),
        }),
        execute: async (args) => {
            const calendar = await getCalendarClient();
            const calendarId = args.calendarId || 'primary';
            const existing = await calendar.events.get({ calendarId, eventId: args.eventId });
            const attendees = existing.data.attendees || [];
            const selfAttendee = attendees.find((a) => a.self);
            if (selfAttendee) {
                selfAttendee.responseStatus = args.responseStatus;
            } else {
                attendees.push({ self: true, responseStatus: args.responseStatus });
            }
            const updated = await calendar.events.patch({
                calendarId,
                eventId: args.eventId,
                requestBody: { attendees },
            });
            return JSON.stringify({ id: updated.data.id, summary: updated.data.summary, responseStatus: args.responseStatus }, null, 2);
        },
    });

    server.addTool({
        name: 'createEvents',
        description: 'Creates multiple Google Calendar events in a batch.',
        parameters: z.object({
            calendarId: z.string().optional().describe('Calendar ID (defaults to "primary").'),
            events: z.array(z.object({
                summary: z.string(),
                start: z.string().describe('ISO 8601 start datetime.'),
                end: z.string().describe('ISO 8601 end datetime.'),
                description: z.string().optional(),
                location: z.string().optional(),
            })).min(1),
        }),
        execute: async (args) => {
            const calendar = await getCalendarClient();
            const calendarId = args.calendarId || 'primary';
            const created = [];
            for (const ev of args.events) {
                const res = await calendar.events.insert({
                    calendarId,
                    requestBody: {
                        summary: ev.summary,
                        description: ev.description,
                        location: ev.location,
                        start: { dateTime: ev.start },
                        end: { dateTime: ev.end },
                    },
                });
                created.push({ id: res.data.id, summary: res.data.summary, htmlLink: res.data.htmlLink });
            }
            return JSON.stringify({ createdCount: created.length, events: created }, null, 2);
        },
    });

    server.addTool({
        name: 'listColors',
        description: 'Lists available Google Calendar event and calendar color IDs.',
        parameters: z.object({}),
        execute: async () => {
            const calendar = await getCalendarClient();
            const res = await calendar.colors.get();
            return JSON.stringify(res.data, null, 2);
        },
    });
}
