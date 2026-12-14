import { EmbedBuilder, MessageFlags } from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { logger } from '../../utils/logger.js';
import { handleInteractionError, createError, ErrorTypes } from '../../utils/errorHandler.js';
import { getColor } from '../../config/bot.js';
import { logEvent, EVENT_TYPES } from '../../services/loggingService.js';
import { getReactionRoleMessage } from '../../services/reactionRoleService.js';

const ROLE_SWITCH_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24 jam
// Opsional: isi Role ID jika ingin mencocokkan ID langsung (misal ['111...', '222...', '333...'])
const FACTION_ROLE_IDS = [];
const FACTION_ROLE_KEYWORDS = ['accretia', 'cora', 'bellato'];

function getRoleCooldownKey(guildId, userId) {
    return `rr_cooldown:${guildId}:${userId}`;
}

function isFactionRole(role) {
    if (!role) return false;
    if (FACTION_ROLE_IDS.length > 0 && FACTION_ROLE_IDS.includes(role.id)) {
        return true;
    }
    const lowerName = String(role.name || '').toLowerCase();
    return FACTION_ROLE_KEYWORDS.some(keyword => lowerName.includes(keyword));
}

function formatUtcTimestamp(ms) {
    const iso = new Date(ms).toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
    return `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;
}

function formatHoursAndMinutes(remainingMs) {
    const totalMinutes = Math.max(1, Math.ceil(remainingMs / 60000));
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;

    const hourPart = `${hours} ${hours === 1 ? 'hour' : 'hours'}`;
    const minutePart = `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
    return `${hourPart} and ${minutePart}`;
}

function buildFactionCooldownMessage(currentRoleName, targetRoleNames, unlockAtMs) {
    const remainingMs = Math.max(0, unlockAtMs - Date.now());
    const targetText = targetRoleNames.length > 0
        ? `**${targetRoleNames.join(', ')}**`
        : 'another faction role';

    return [
        '🎭 **Faction Role Cooldown Active**',
        `You have been assigned the **${currentRoleName}** role.`,
        `Since you currently hold the **${currentRoleName}** role, you cannot switch to ${targetText} yet.`,
        `You can switch roles again at **${formatUtcTimestamp(unlockAtMs)}** (**${formatHoursAndMinutes(remainingMs)}** remaining).`,
    ].join('\n');
}

export async function handleReactionRolesSelectMenu(interaction, client) {
    try {
        const deferSuccess = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
        if (!deferSuccess) return;

        if (!interaction.inGuild() || !interaction.guild || !interaction.member) {
            throw createError(
                'Reaction role interaction used outside a guild context',
                ErrorTypes.VALIDATION,
                'This reaction role menu can only be used inside a server.',
                { userId: interaction.user.id }
            );
        }

        const reactionRoleData = await getReactionRoleMessage(client, interaction.guildId, interaction.message.id);

        if (!reactionRoleData) {
            return interaction.editReply({
                embeds: [
                    new EmbedBuilder()
                        .setDescription('❌ This reaction role message is no longer active.')
                        .setColor(getColor('error'))
                ]
            });
        }

        const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => interaction.member);
        const selectedRoleIds = interaction.values;
        const me = interaction.guild.members.me ?? await interaction.guild.members.fetchMe().catch(() => null);

        if (!me) {
            throw createError(
                'Unable to fetch bot member for permission validation',
                ErrorTypes.PERMISSION,
                'I could not verify my server permissions. Please try again.',
                { guildId: interaction.guildId }
            );
        }

        if (!me.permissions.has('ManageRoles')) {
            throw createError(
                'Bot missing ManageRoles permission',
                ErrorTypes.PERMISSION,
                'I do not have permission to manage roles in this server.',
                { guildId: interaction.guildId }
            );
        }

        const botRolePosition = me.roles.highest.position;
        const availableRoleIds = Array.isArray(reactionRoleData.roles)
            ? reactionRoleData.roles
            : (typeof reactionRoleData.roles === 'object' ? Object.values(reactionRoleData.roles) : []);

        const factionRoles = availableRoleIds
            .map(id => interaction.guild.roles.cache.get(id))
            .filter(role => isFactionRole(role));

        const heldFactionRoles = factionRoles.filter(role => member.roles.cache.has(role.id));
        const isLeavingOrSwitchingFaction = heldFactionRoles.some(
            role => !selectedRoleIds.includes(role.id)
        );

        const cooldownKey = getRoleCooldownKey(interaction.guildId, member.id);

        if (isLeavingOrSwitchingFaction) {
            let lastSwitchAt = Number(await client.db?.get(cooldownKey).catch(() => 0)) || 0;
            if (lastSwitchAt <= 0) {
                lastSwitchAt = Date.now();
                await client.db?.set(cooldownKey, lastSwitchAt).catch(() => {});
            }

            const elapsed = Date.now() - lastSwitchAt;
            if (elapsed < ROLE_SWITCH_COOLDOWN_MS) {
                const unlockAtMs = lastSwitchAt + ROLE_SWITCH_COOLDOWN_MS;
                const currentRoleName = heldFactionRoles.map(r => r.name).join(', ');
                const targetRoleNames = selectedRoleIds
                    .map(id => interaction.guild.roles.cache.get(id)?.name)
                    .filter(Boolean);

                const noticeText = buildFactionCooldownMessage(currentRoleName, targetRoleNames, unlockAtMs);
                return interaction.editReply({
                    content: noticeText,
                    embeds: [],
                });
            }
        }

        const addedRoles = [];
        const removedRoles = [];
        const skippedRoles = [];
        let factionNewlyAssigned = false;

        for (const roleId of selectedRoleIds) {
            if (!availableRoleIds.includes(roleId)) continue;

            const role = interaction.guild.roles.cache.get(roleId);
            if (!role) {
                skippedRoles.push(roleId);
                continue;
            }

            const roleHasDangerousPermissions = role.permissions.has([
                'Administrator',
                'ManageGuild',
                'ManageRoles',
                'ManageChannels',
                'ManageWebhooks',
                'BanMembers',
                'KickMembers',
                'MentionEveryone'
            ]);

            if (role.managed || roleHasDangerousPermissions || role.position >= botRolePosition) {
                skippedRoles.push(role.name);
                continue;
            }

            if (!member.roles.cache.has(roleId)) {
                try {
                    await member.roles.add(role);
                    addedRoles.push(role.name);
                    if (isFactionRole(role)) {
                        factionNewlyAssigned = true;
                    }
                } catch (roleError) {
                    logger.error(`Failed to add role ${role.name} to ${member.user.tag}:`, roleError);
                    skippedRoles.push(role.name);
                }
            }
        }

        for (const roleId of availableRoleIds) {
            if (selectedRoleIds.includes(roleId)) continue;

            const role = interaction.guild.roles.cache.get(roleId);
            if (!role || role.position >= botRolePosition) continue;

            if (member.roles.cache.has(roleId)) {
                try {
                    await member.roles.remove(role);
                    removedRoles.push(role.name);
                } catch (roleError) {
                    logger.error(`Failed to remove role ${role.name} from ${member.user.tag}:`, roleError);
                }
            }
        }

        if (factionNewlyAssigned) {
            await client.db?.set(cooldownKey, Date.now()).catch(() => {});
        }

        let description = '🎭 **Roles updated successfully!**\n\n';
        if (addedRoles.length > 0) {
            description += `✅ **Added:** ${addedRoles.map(name => `**${name}**`).join(', ')}\n`;
        }
        if (removedRoles.length > 0) {
            description += `❌ **Removed:** ${removedRoles.map(name => `**${name}**`).join(', ')}\n`;
        }
        if (addedRoles.length === 0 && removedRoles.length === 0) {
            description += 'No changes were made to your roles.';
        }
        if (skippedRoles.length > 0) {
            description += `\n⚠️ **Skipped:** ${skippedRoles.length} role${skippedRoles.length !== 1 ? 's' : ''} (permission issues)`;
        }

        const responseEmbed = new EmbedBuilder()
            .setDescription(description)
            .setColor(getColor('success'))
            .setTimestamp();

        await interaction.editReply({ embeds: [responseEmbed] });

        if (addedRoles.length > 0 && removedRoles.length === 0) {
            try {
                await logEvent({
                    client,
                    guildId: interaction.guildId,
                    eventType: EVENT_TYPES.REACTION_ROLE_UPDATE,
                    data: {
                        description: `Reaction roles updated for ${member.user.tag}`,
                        userId: member.user.id,
                        channelId: interaction.channelId,
                        fields: [
                            { name: '👤 Member', value: `${member.user.tag} (${member.user.id})`, inline: false },
                            { name: '✅ Roles Added', value: addedRoles.join(', '), inline: false }
                        ]
                    }
                });
            } catch (logError) {
                logger.warn('Failed to log reaction role update:', logError);
            }
        }

        logger.info(`Reaction roles updated for ${member.user.tag}: +${addedRoles.length}, -${removedRoles.length}`);
    } catch (error) {
        await handleInteractionError(interaction, error, {
            type: 'select_menu',
            customId: 'reaction_roles'
        });
    }
}
