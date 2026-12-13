import { Events } from 'discord.js';
import { upsertCachedInvite } from '../services/inviteTrackerService.js';

export default {
  name: Events.InviteCreate,
  once: false,
  async execute(invite) {
    upsertCachedInvite(invite);
  },
};
