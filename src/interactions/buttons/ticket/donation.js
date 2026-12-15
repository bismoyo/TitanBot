async function handlePanelBannerUpload(selectInteraction, rootInteraction, guildConfig, guildId, client) {
    const modalId = 'ticket_cfg_panel_banner_file';
    await selectInteraction.showModal({
        custom_id: modalId,
        title: 'Set Ticket Banner Image',
        components: [
            {
                type: 18, // Label
                label: 'Upload banner image file',
                description: 'Drop file here or browse (.png, .jpg, .gif, .webp)',
                component: {
                    type: 19, // FileUpload
                    custom_id: 'banner_file_upload',
                    min_values: 1,
                    max_values: 1,
                    required: true,
                },
            },
        ],
    });

    const submitted = await selectInteraction
        .awaitModalSubmit({
            filter: i => i.customId === modalId && i.user.id === selectInteraction.user.id,
            time: 120_000,
        })
        .catch(() => null);

    if (!submitted) return;

    const uploadedCollection = submitted.fields?.getUploadedFiles?.('banner_file_upload');
    const resolvedAttachments = submitted.data?.resolved?.attachments ?? submitted.resolved?.attachments;

    let attachment = null;
    if (uploadedCollection && typeof uploadedCollection.first === 'function') {
        attachment = uploadedCollection.first();
    } else if (uploadedCollection instanceof Map || uploadedCollection instanceof Set) {
        attachment = [...uploadedCollection.values()][0] ?? null;
    } else if (Array.isArray(uploadedCollection)) {
        attachment = uploadedCollection[0] ?? null;
    }

    if (!attachment && resolvedAttachments) {
        if (typeof resolvedAttachments.first === 'function') {
            attachment = resolvedAttachments.first();
        } else if (resolvedAttachments instanceof Map) {
            attachment = [...resolvedAttachments.values()][0] ?? null;
        } else if (typeof resolvedAttachments === 'object') {
            attachment = Object.values(resolvedAttachments)[0] ?? null;
        }
    }

    if (!attachment?.url) {
        await replyUserError(submitted, {
            type: ErrorTypes.VALIDATION,
            message: 'File gambar tidak terbaca. Pastikan kamu mengunggah file gambar yang valid.',
        });
        return;
    }

    if (!guildConfig.ticketLogsChannelId) {
        await replyUserError(submitted, {
            type: ErrorTypes.CONFIGURATION,
            message: 'Ticket Logs Channel belum diatur. Atur dulu **Set Ticket Logs Channel** di dashboard agar file banner bisa disimpan permanen.',
        });
        return;
    }

    const logsChannel = await rootInteraction.guild.channels
        .fetch(guildConfig.ticketLogsChannelId)
        .catch(() => null);

    if (!logsChannel || !logsChannel.isTextBased()) {
        await replyUserError(submitted, {
            type: ErrorTypes.CONFIGURATION,
            message: 'Ticket Logs Channel tidak ditemukan atau bukan text channel yang valid.',
        });
        return;
    }

    let permanentUrl = null;
    const fileName = attachment.name || 'ticket-banner.png';

    try {
        const response = await fetch(attachment.url);
        if (!response.ok) {
            throw new Error(`HTTP ${response.status} saat mengambil file upload`);
        }
        const arrayBuffer = await response.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);

        const discordFile = new AttachmentBuilder(buffer, { name: fileName });
        const archiveMessage = await logsChannel.send({
            content: `🖼️ **Ticket Panel Banner Asset** (diunggah oleh <@${submitted.user.id}>)`,
            files: [discordFile],
        });

        const storedAttachment = archiveMessage.attachments.first();
        permanentUrl = storedAttachment?.url || null;
    } catch (uploadError) {
        logger.error('Failed archiving banner file to ticketLogsChannelId:', uploadError);
        await replyUserError(submitted, {
            type: ErrorTypes.UNKNOWN,
            message: 'Gagal menyimpan file banner ke Ticket Logs Channel. Pastikan bot punya izin **View Channel**, **Send Messages**, dan **Attach Files** di channel log.',
        });
        return;
    }

    if (!permanentUrl || !isValidHttpUrl(permanentUrl)) {
        await replyUserError(submitted, {
            type: ErrorTypes.UNKNOWN,
            message: 'URL permanen dari channel log tidak berhasil didapatkan.',
        });
        return;
    }

    guildConfig.ticketPanelBannerUrl = permanentUrl;
    await setGuildConfig(client, guildId, guildConfig);

    const panelUpdated = await updateLivePanel(client, rootInteraction.guild, guildConfig, guildId);

    await submitted.reply({
        embeds: [
            successEmbed(
                '✅ Banner Image Updated',
                `Banner **${fileName}** berhasil diarsipkan ke <#${guildConfig.ticketLogsChannelId}> dan URL-nya disimpan.${panelUpdated ? '\nPanel ticket live sudah ikut diperbarui.' : '\n> **Note:** Panel live tidak ditemukan. Gunakan **Repost Panel** di dashboard.'}`,
            ).setImage(permanentUrl),
        ],
        flags: MessageFlags.Ephemeral,
    });

    await refreshDashboard(rootInteraction, guildConfig, guildId, client);
}
