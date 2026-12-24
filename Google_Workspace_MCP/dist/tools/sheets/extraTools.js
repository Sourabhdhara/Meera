import { z } from 'zod';
import { getSheetsClient } from '../../clients.js';

function parseCsvRows(csvText) {
    return String(csvText || '')
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .map((line) => {
            const cells = [];
            let cur = '';
            let inQuotes = false;
            for (let i = 0; i < line.length; i++) {
                const ch = line[i];
                if (ch === '"') {
                    if (inQuotes && line[i + 1] === '"') { cur += '"'; i++; }
                    else inQuotes = !inQuotes;
                } else if (ch === ',' && !inQuotes) {
                    cells.push(cur);
                    cur = '';
                } else {
                    cur += ch;
                }
            }
            cells.push(cur);
            return cells;
        });
}

export function register(server) {
    server.addTool({
        name: 'appendCsvRows',
        description: 'Parses CSV text and appends rows to a Google Spreadsheet.',
        parameters: z.object({
            spreadsheetId: z.string().min(1),
            range: z.string().min(1).describe('Target sheet/range, e.g. "Sheet1!A1".'),
            csvData: z.string().min(1).describe('CSV text rows to append.'),
        }),
        execute: async (args) => {
            const sheets = await getSheetsClient();
            const values = parseCsvRows(args.csvData);
            const res = await sheets.spreadsheets.values.append({
                spreadsheetId: args.spreadsheetId,
                range: args.range,
                valueInputOption: 'USER_ENTERED',
                requestBody: { values },
            });
            return JSON.stringify(res.data, null, 2);
        },
    });

    server.addTool({
        name: 'updateCsvValues',
        description: 'Parses CSV text and updates a range in a Google Spreadsheet.',
        parameters: z.object({
            spreadsheetId: z.string().min(1),
            range: z.string().min(1).describe('Target range, e.g. "Sheet1!A1:D10".'),
            csvData: z.string().min(1).describe('CSV text values to write.'),
        }),
        execute: async (args) => {
            const sheets = await getSheetsClient();
            const values = parseCsvRows(args.csvData);
            const res = await sheets.spreadsheets.values.update({
                spreadsheetId: args.spreadsheetId,
                range: args.range,
                valueInputOption: 'USER_ENTERED',
                requestBody: { values },
            });
            return JSON.stringify(res.data, null, 2);
        },
    });
}
