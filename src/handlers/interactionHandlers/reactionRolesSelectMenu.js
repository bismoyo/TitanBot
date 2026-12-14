import { EmbedBuilder, MessageFlags } from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { logger } from '../../utils/logger.js';
import { handleInteractionError, createError, ErrorTypes } from '../../utils/errorHandler.js';
import { getColor } from '../../config/bot.js';
import { logEvent, EVENT_TYPES } from '../../services/loggingService.js';
import { getReactionRoleMessage } from '../../services/reactionRoleService.js';

const ROLE_SWITCH_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24 jam
const ACCRETIA_ROLE_ID = ''; // Opsional: isi Role ID Accretia jika ingin mencocokkan ID langsung
const ACCRETIA_ROLE_KEYWORD = 'accretia';

function getRoleCooldownKey(guildId, userId) {
    return `rr_cooldown:${guildId}:${userId}`;
}

function isAccretiaRole(role) {
    if (!role) return false;
    if (ACCRETIA_ROLE_ID && role.id === ACCRETIA_ROLE_ID) return true;
    return String(role.name || '').toLowerCase().includes(ACCRETIA_ROLE_KEYWORD);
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

function buildFactionCooldownMessage(accretiaRoleName, targetRoleNames, unlockAtMs) {
    const remainingMs = Math.max(0, unlockAtMs - Date.now());
    const targetText = targetRoleNames.length > 0
        ? `**${targetRoleNames.join(', ')}**`
        : 'another faction role';

    return [
        '🎭 **Faction Role Cooldown Active**',
        `You have been assigned the **${accretiaRoleName}** role.`,
        `Since you currently hold the **${accretiaRoleName}** role, you cannot switch to ${targetText} yet.`,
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

        const accretiaRole = availableRoleIds
            .map(id => interaction.guild.roles.cache.get(id))
            .find(role => isAccretiaRole(role));

        const cooldownKey = getRoleCooldownKey(interaction.guildId, member.id);
        const memberHasAccretia = accretiaRole ? member.roles.cache.has(accretiaRole.id) : false;
        const isLeavingOrSwitchingAccretia = memberHasAccretia && !selectedRoleIds.includes(accretiaRole.id);

        if (isLeavingOrSwitchingAccretia) {
            let lastSwitchAt = Number(await client.db?.get(cooldownKey).catch(() => 0)) || 0;
            if (lastSwitchAt <= 0) {
                lastSwitchAt = Date.now();
                await client.db?.set(cooldownKey, lastSwitchAt).catch(() => {});
            }

            const elapsed = Date.now() - lastSwitchAt;
            if (elapsed < ROLE_SWITCH_COOLDOWN_MS) {
                const unlockAtMs = lastSwitchAt + ROLE_SWITCH_COOLDOWN_MS;
                const targetRoleNames = selectedRoleIds
                    .map(id => interaction.guild.roles.cache.get(id)?.name)
                    .filter(Boolean);

                const noticeText = buildFactionCooldownMessage(accretiaRole.name, targetRoleNames, unlockAtMs);
                return interaction.editReply({
                    content: noticeText,
                    embeds: [],
                });
            }
        }

        const addedRoles = [];
        const removedRoles = [];
        const skippedRoles = [];
        let accretiaAssignedNow = false;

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
                    if (isAccretiaRole(role)) {
                        accretiaAssignedNow = true;
                    }
                } catch (roleError) {
                    logger.error(`Failed to add role ${role.name} to ${member.user.tag}:`, roleError);
                    skippedRoles.push(role.name);
                }
            } else if (isAccretiaRole(role)) {
                accretiaAssignedNow = true;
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

        if (accretiaAssignedNow) {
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
