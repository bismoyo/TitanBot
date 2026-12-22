import { SlashCommandBuilder } from 'discord.js';
import { handleAsk } from './modules/wiki_ask.js';

export default {
    data: new SlashCommandBuilder()
        .setName('wiki')
        .setDescription('Ask about RF Online items from the server wiki')
        .addStringOption(option =>
            option
                .setName('pertanyaan')
                .setDescription('What do you want to know?')
                .setRequired(true)
                .setMinLength(3)
                .setMaxLength(600)
        ),

    async execute(interaction, guildConfig, client) {
        await handleAsk(interaction, client);
    },
};
