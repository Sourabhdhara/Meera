import { z } from 'zod';
import { listAccounts, switchAccount, addAccount, removeAccount } from '../auth.js';
import { resetGoogleClients } from '../clients.js';

export function registerAccountTools(server) {
    server.addTool({
        name: 'account_list',
        description: 'Lists all connected Google accounts for Google Workspace (Docs, Drive, Sheets, Gmail, Calendar) and shows which one is active.',
        parameters: z.object({}),
        execute: async () => {
            const idx = await listAccounts();
            return JSON.stringify({
                active: idx.active,
                accounts: Object.entries(idx.accounts).map(([id, info]) => ({
                    account_id: id,
                    active: id === idx.active,
                    addedAt: info?.addedAt
                }))
            }, null, 2);
        }
    });

    server.addTool({
        name: 'account_add',
        description: 'Authenticates and adds a new Google account under a friendly nickname (e.g. "work", "personal") and sets it as active.',
        parameters: z.object({
            account_id: z.string().min(1).describe('Nickname for the new account (e.g. "work", "personal")')
        }),
        execute: async (args) => {
            const idx = await addAccount(args.account_id);
            resetGoogleClients();
            return `Successfully added and switched to Google account '${idx.active}'. Total accounts: ${Object.keys(idx.accounts).length}.`;
        }
    });

    server.addTool({
        name: 'account_switch',
        description: 'Switches the active Google account to an already-connected account_id.',
        parameters: z.object({
            account_id: z.string().min(1).describe('Account nickname to switch to (use account_list to see available IDs)')
        }),
        execute: async (args) => {
            const idx = await switchAccount(args.account_id);
            resetGoogleClients();
            return `Switched active Google account to '${idx.active}'.`;
        }
    });

    server.addTool({
        name: 'account_remove',
        description: 'Removes a connected Google account by account_id. Cannot remove the last remaining account.',
        parameters: z.object({
            account_id: z.string().min(1).describe('Account nickname to remove')
        }),
        execute: async (args) => {
            const idx = await removeAccount(args.account_id);
            resetGoogleClients();
            return `Removed account '${args.account_id}'. Active account is now '${idx.active}'.`;
        }
    });
}
