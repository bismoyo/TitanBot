import { Events } from 'discord.js';
import { removeCachedInvite } from '../services/inviteTrackerService.js';

export default {
  name: Events.InviteDelete,
  once: false,
  async execute(invite) {
    removeCachedInvite(invite);
  },
};
