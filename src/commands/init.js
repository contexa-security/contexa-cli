'use strict';

const { Option } = require('commander');
const { t } = require('../core/i18n');
const { executeInit } = require('../core/init-application');

module.exports = function registerInitCommand(program) {
  program
    .command('init')
    .description(t('init.description'))
    .option('--dir <path>', t('init.option.dir'))
    .addOption(new Option('--provider <name>', t('init.option.provider')).choices(['dedicated', 'hybrid', 'ollama', 'openai', 'anthropic']))
    .option('--llm-url <url>', t('init.option.llmUrl'))
    .addOption(new Option('--mode <mode>', t('init.option.mode')).choices(['sandbox', 'full']))
    .addOption(new Option('--ownership <owner>', t('init.option.ownership')).choices(['host', 'contexa']))
    .option('--yes', t('init.option.yes'))
    .option('--db-url <jdbc-url>', t('init.option.dbUrl'))
    .option('--db-username <name>', t('init.option.dbUsername'))
    .action(executeInit);
};
