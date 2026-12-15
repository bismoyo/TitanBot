import { PermissionFlagsBits } from 'discord.js';

const PERMISSION_FLAG_MAP = {
    ManageChannels: PermissionFlagsBits.ManageChannels,
    Administrator: PermissionFlagsBits.Administrator,
    ManageGuild: PermissionFlagsBits.ManageGuild,
    ManageRoles: PermissionFlagsBits.ManageRoles,
    ModerateMembers: PermissionFlagsBits.ModerateMembers,
    BanMembers: PermissionFlagsBits.BanMembers,
    KickMembers: PermissionFlagsBits.KickMembers,
};

export async function checkCommandPermission(interaction, config = {}, requiredPermissions = []) {
    if (!interaction?.member) {
        return false;
    }

    if (interaction.member.permissions?.has(PermissionFlagsBits.Administrator)) {
        return true;
    }

    const permsToCheck = Array.isArray(requiredPermissions) ? requiredPermissions : [requiredPermissions];
    for (const permName of permsToCheck) {
        const flag = PERMISSION_FLAG_MAP[permName] || PermissionFlagsBits[permName];
        if (flag && interaction.member.permissions?.has(flag)) {
            return true;
        }
    }

    const extraRoleIds = [
        config?.donationStaffRoleId,
        config?.ticketStaffRoleId,
        config?.adminRoleId,
    ].filter(Boolean);

    if (extraRoleIds.length > 0 && interaction.member.roles?.cache) {
        return extraRoleIds.some((roleId) => interaction.member.roles.cache.has(roleId));
    }

    return false;
}
