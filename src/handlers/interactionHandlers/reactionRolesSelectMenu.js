import { EmbedBuilder, MessageFlags } from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { logger } from '../../utils/logger.js';
import { handleInteractionError, createError, ErrorTypes } from '../../utils/errorHandler.js';
import { getColor } from '../../config/bot.js';
import { logEvent, EVENT_TYPES } from '../../services/loggingService.js';
import { getReactionRoleMessage } from '../../services/reactionRoleService.js';

const ROLE_SWITCH_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24 jam

function getRoleCooldownKey(guildId, userId) {
    return `rr_cooldown:${guildId}:${userId}`;
}

function unwrapDbValue(raw) {
    let current = raw;
    const seen = new Set();

    while (current && typeof current === 'object' && !seen.has(current)) {
        seen.add(current);
        if (current.ok !== undefined && current.value !== undefined) {
            current = current.value;
            continue;
        }
        if (current.value !== undefined && current.lastSwitchAt === undefined) {
            current = current.value;
            continue;
        }
        break;
    }

    if (typeof current === 'string') {
        const trimmed = current.trim();
        if (!trimmed) return null;
        if (trimmed.startsWith('{') || trimmed.startsWith('"')) {
            try {
                const parsed = JSON.parse(trimmed);
                return typeof parsed === 'string' ? JSON.parse(parsed) : parsed;
            } catch {
                return Number(trimmed) || null;
            }
        }
        return Number(trimmed) || null;
    }

    return current;
}

async function readCooldownState(client, key) {
    if (!client?.db?.get) return null;
    const raw = await client.db.get(key).catch(() => null);
    const parsed = unwrapDbValue(raw);
    if (!parsed) return null;

    if (typeof parsed === 'object' && parsed !== null) {
        const ts = Number(parsed.lastSwitchAt) || 0;
        if (ts <= 0) return null;
        return {
            lastSwitchAt: ts,
            lockedRoleId: parsed.lockedRoleId ? String(parsed.lockedRoleId) : null,
            lockedRoleName: parsed.lockedRoleName || null,
        };
    }

    const ts = Number(parsed) || 0;
    if (ts <= 0) return null;
    return {
        lastSwitchAt: ts,
        lockedRoleId: null,
        lockedRoleName: null,
    };
}

async function writeCooldownState(client, key, state) {
    if (!client?.db?.set) return;
    const payload = {
        lastSwitchAt: Number(state.lastSwitchAt) || Date.now(),
        lockedRoleId: state.lockedRoleId ? String(state.lockedRoleId) : null,
        lockedRoleName: state.lockedRoleName || null,
    };
    await client.db.set(key, payload).catch((err) => {
        logger.warn(`Failed to save cooldown state for key ${key}:`, err);
    });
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

function buildRoleCooldownMessage(currentRoleNames, targetRoleNames, unlockAtMs) {
    const remainingMs = Math.max(0, unlockAtMs - Date.now());
    const currentText = currentRoleNames.length > 0
        ? `**${currentRoleNames.join(', ')}**`
        : 'your initial role';
    const targetText = targetRoleNames.length > 0
        ? `**${targetRoleNames.join(', ')}**`
        : 'another role';

    return [
        '🎭 **Role Switch Cooldown Active**',
        `You currently hold the ${currentText} role.`,
        `Since you currently hold ${currentText}, you cannot switch to ${targetText} yet.`,
        `You can switch roles again at **${formatUtcTimestamp(unlockAtMs)}** (**${formatHoursAndMinutes(remainingMs)}** remaining).`,
    ].join('\n');
}

function normalizeAvailableRoleIds(rolesField) {
    if (Array.isArray(rolesField)) {
        return rolesField.map(String);
    }
    if (rolesField && typeof rolesField === 'object') {
        return Object.values(rolesField).map(String);
    }
    return [];
}

async function resolveRoleById(guild, roleId) {
    if (!guild || !roleId) return null;
    return guild.roles.cache.get(roleId)
        ?? await guild.roles.fetch(roleId).catch(() => null);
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
        const selectedRoleIds = Array.isArray(interaction.values) ? interaction.values.map(String) : [];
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
        const availableRoleIds = normalizeAvailableRoleIds(reactionRoleData.roles);

        const heldPanelRoles = [];
        for (const id of availableRoleIds) {
            const role = await resolveRoleById(interaction.guild, id);
            if (role && member.roles.cache.has(role.id)) {
                heldPanelRoles.push(role);
            }
        }

        const cooldownKey = getRoleCooldownKey(interaction.guildId, member.id);
        let cooldownState = await readCooldownState(client, cooldownKey);

        if (cooldownState && (Date.now() - cooldownState.lastSwitchAt) >= ROLE_SWITCH_COOLDOWN_MS) {
            cooldownState = null;
        }

        const lockedRole = cooldownState?.lockedRoleId
            ? await resolveRoleById(interaction.guild, cooldownState.lockedRoleId)
            : null;

        // Blokir lebih awal sebelum loop add/remove role jika cooldown 24 jam masih aktif
        if (cooldownState && (Date.now() - cooldownState.lastSwitchAt) < ROLE_SWITCH_COOLDOWN_MS) {
            const triesToChangeOrClear = lockedRole
                ? (
                    selectedRoleIds.length !== 1 ||
                    selectedRoleIds[0] !== lockedRole.id ||
                    !member.roles.cache.has(lockedRole.id) ||
                    selectedRoleIds.some(id => availableRoleIds.includes(id) && id !== lockedRole.id)
                )
                : (
                    heldPanelRoles.length > 0 &&
                    (
                        selectedRoleIds.length !== heldPanelRoles.length ||
                        heldPanelRoles.some(r => !selectedRoleIds.includes(r.id)) ||
                        selectedRoleIds.some(id => availableRoleIds.includes(id) && !member.roles.cache.has(id))
                    )
                );

            if (triesToChangeOrClear) {
                if (lockedRole && !lockedRole.managed && lockedRole.position < botRolePosition) {
                    if (!member.roles.cache.has(lockedRole.id)) {
                        await member.roles.add(lockedRole).catch(() => {});
                    }
                    for (const rId of availableRoleIds) {
                        if (rId === lockedRole.id) continue;
                        const extraRole = await resolveRoleById(interaction.guild, rId);
                        if (extraRole && extraRole.position < botRolePosition && member.roles.cache.has(rId)) {
                            await member.roles.remove(extraRole).catch(() => {});
                        }
                    }
                }

                const unlockAtMs = cooldownState.lastSwitchAt + ROLE_SWITCH_COOLDOWN_MS;
                const currentNames = lockedRole
                    ? [lockedRole.name]
                    : (heldPanelRoles.length > 0
                        ? heldPanelRoles.map(r => r.name)
                        : (cooldownState.lockedRoleName ? [cooldownState.lockedRoleName] : []));
                const targetNames = [];
                for (const id of selectedRoleIds) {
                    const targetRole = await resolveRoleById(interaction.guild, id);
                    if (targetRole?.name) {
                        targetNames.push(targetRole.name);
                    }
                }

                logger.info(
                    `Reaction role switch blocked by cooldown for ${member.user.tag}: locked=${lockedRole?.id || 'none'}, selected=${selectedRoleIds.join(',') || 'none'}`
                );

                const noticeText = buildRoleCooldownMessage(currentNames, targetNames, unlockAtMs);
                return interaction.editReply({
                    content: noticeText,
                    embeds: [],
                });
            }
        }

        const addedRoles = [];
        const removedRoles = [];
        const skippedRoles = [];
        let newlyAssignedRole = null;

        for (const roleId of selectedRoleIds) {
            if (!availableRoleIds.includes(roleId)) continue;

            const role = await resolveRoleById(interaction.guild, roleId);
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
                    if (!newlyAssignedRole) {
                        newlyAssignedRole = role;
                    }
                } catch (roleError) {
                    logger.error(`Failed to add role ${role.name} to ${member.user.tag}:`, roleError);
                    skippedRoles.push(role.name);
                }
            }
        }

        for (const roleId of availableRoleIds) {
            if (selectedRoleIds.includes(roleId)) continue;

            const role = await resolveRoleById(interaction.guild, roleId);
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

        // Simpan cooldown baru atau backfill lockedRoleId jika data cooldown lama belum punya lockedRoleId
        if ((!cooldownState || !cooldownState.lockedRoleId) && (newlyAssignedRole || heldPanelRoles.length > 0)) {
            const primaryRole = newlyAssignedRole || heldPanelRoles[0];
            await writeCooldownState(client, cooldownKey, {
                lastSwitchAt: cooldownState?.lastSwitchAt || Date.now(),
                lockedRoleId: primaryRole?.id || null,
                lockedRoleName: primaryRole?.name || null,
            });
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
