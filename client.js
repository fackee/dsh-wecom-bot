window.__ModuleLoader__.load({
  id: 'dsh-wecom-bot',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect } = React;

    // plugins.row.config entry key: `<bundle package>#<row id>`.
    const ROW_KEY = 'dsh-wecom-bot#wecom-bot-bridge';

    const STRINGS = {
      zh: {
        summary: (n) => `管理企业微信机器人：已配置 ${n} 个（填 BotID 后即可为它配置 Secret）`,
        unavailable: '当前页面不接受该插件的配置写入。',
        loading: '正在读取配置…',
        pageTitle: '企业微信机器人（按 BotID 配置 Secret）',
        pageHint: '保存后插件自动重启并重连。列表非空时忽略单机器人模式的顶层 botId/secret。Secret 保存在本机 profile 配置中，请勿外传。',
        colBotId: 'BotID',
        colSecret: 'Secret',
        colPreset: 'Preset 覆盖',
        colGroups: '群聊',
        colGreeting: '欢迎语',
        botIdPh: '企业微信机器人 BotID',
        secretPh: '该 BotID 对应的 Secret',
        presetPh: '留空用全局 agentPreset',
        greetingPh: '进入会话时发送（可留空）',
        add: '＋ 添加机器人',
        remove: '删除',
        save: '保存并重连',
        saving: '保存中…',
        saved: '已保存，插件正在重启并重连。',
        saveFailed: '保存被拒绝，请检查输入后重试。',
        invalid: '每个机器人条目都需要 BotID 和 Secret。',
        duplicate: '存在重复的 BotID。',
        showSecret: '显示',
        hideSecret: '隐藏',
        empty: '还没有机器人。点击「添加机器人」，填入 BotID 与对应 Secret。',
        botsField: 'bots',
      },
      en: {
        summary: (n) => `Manage WeCom bots: ${n} configured (enter a BotID, then its Secret)`,
        unavailable: 'This page does not accept configuration writes for this plugin.',
        loading: 'Loading configuration…',
        pageTitle: 'WeCom bots (one Secret per BotID)',
        pageHint: 'Saving restarts the plugin and reconnects. A non-empty list overrides single-bot botId/secret. Secrets live in the local profile configuration — keep them private.',
        colBotId: 'BotID',
        colSecret: 'Secret',
        colPreset: 'Preset override',
        colGroups: 'Groups',
        colGreeting: 'Welcome',
        botIdPh: 'WeCom bot BotID',
        secretPh: 'Secret for this BotID',
        presetPh: 'Empty = global agentPreset',
        greetingPh: 'Sent on first entry (optional)',
        add: '＋ Add bot',
        remove: 'Remove',
        save: 'Save & reconnect',
        saving: 'Saving…',
        saved: 'Saved; the plugin is restarting and reconnecting.',
        saveFailed: 'The save was rejected; check the inputs and retry.',
        invalid: 'Every bot entry needs a BotID and a Secret.',
        duplicate: 'Duplicate BotID entries exist.',
        showSecret: 'Show',
        hideSecret: 'Hide',
        empty: 'No bots yet. Add one with its BotID and matching Secret.',
        botsField: 'bots',
      },
    };
    const t = (key) => {
      const lang = (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
      return STRINGS[lang][key];
    };

    const styles = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 12, width: '100%' },
      hint: { opacity: 0.72, fontSize: 12, lineHeight: 1.6, margin: 0 },
      table: { display: 'flex', flexDirection: 'column', gap: 8 },
      row: {
        display: 'grid',
        gridTemplateColumns: 'minmax(140px, 1.1fr) minmax(180px, 1.4fr) minmax(120px, 0.9fr) auto minmax(160px, 1.2fr) auto',
        gap: 8, alignItems: 'center',
        padding: '8px 10px',
        border: '1px solid var(--dsh-border, rgba(127,127,127,0.28))',
        borderRadius: 8,
      },
      input: {
        width: '100%', boxSizing: 'border-box', fontSize: 13,
        padding: '5px 8px', borderRadius: 6,
        border: '1px solid var(--dsh-border, rgba(127,127,127,0.28))',
        background: 'transparent', color: 'inherit',
      },
      secretBox: { display: 'flex', gap: 4, alignItems: 'center', minWidth: 0 },
      secretToggle: { fontSize: 11, padding: '3px 6px', cursor: 'pointer', whiteSpace: 'nowrap' },
      checkboxBox: { display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, whiteSpace: 'nowrap' },
      remove: { fontSize: 12, padding: '4px 8px', cursor: 'pointer', whiteSpace: 'nowrap' },
      toolbar: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' },
      add: { fontSize: 13, padding: '5px 10px', cursor: 'pointer' },
      save: { fontSize: 13, padding: '5px 14px', cursor: 'pointer', fontWeight: 600 },
      notice: { fontSize: 12, margin: 0 },
      empty: { opacity: 0.7, fontSize: 13, margin: 0 },
      summaryText: { margin: 0, fontSize: 13 },
    };

    function emptyDraft() {
      return { botId: '', secret: '', agentPreset: '', allowGroups: false, greeting: '' };
    }

    /** Coerce one schema-resolved bot entry into the editor draft shape. */
    function toDraft(entry) {
      return {
        botId: String(entry?.botId ?? ''),
        secret: String(entry?.secret ?? ''),
        agentPreset: String(entry?.agentPreset ?? ''),
        allowGroups: entry?.allowGroups === true,
        greeting: String(entry?.greeting ?? ''),
      };
    }

    function WeComBotsConfig({ view, form }) {
      const snapshot = form ? form.state : undefined;
      const value = snapshot && snapshot.status === 'ready' ? snapshot.value : undefined;
      const configured = Array.isArray(value?.bots) ? value.bots : null;

      const [draft, setDraft] = useState([]);
      const [dirty, setDirty] = useState(false);
      const [visible, setVisible] = useState(() => new Set());
      const [notice, setNotice] = useState(null); // {kind, text}

      // Reseed the draft from the accepted Host value until the user edits.
      useEffect(() => {
        if (configured === null || dirty) return;
        setDraft(configured.map(toDraft));
      }, [configured, dirty]);

      if (view === 'summary') {
        return h('span', null, t('summary')(Array.isArray(value?.bots) ? value.bots.length : 0));
      }
      if (!form) return h('p', { style: styles.empty }, t('unavailable'));
      if (snapshot === undefined || snapshot.status === 'loading') {
        return h('p', { style: styles.empty }, t('loading'));
      }
      if (!snapshot.writable) return h('p', { style: styles.empty }, t('unavailable'));

      const updateRow = (index, patch) => {
        setDraft((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
        setDirty(true);
        setNotice(null);
      };
      const addRow = () => {
        setDraft((rows) => [...rows, emptyDraft()]);
        setDirty(true);
        setNotice(null);
      };
      const removeRow = (index) => {
        setDraft((rows) => rows.filter((_, i) => i !== index));
        setDirty(true);
        setNotice(null);
      };
      const toggleSecret = (index) => {
        setVisible((shown) => {
          const next = new Set(shown);
          if (next.has(index)) next.delete(index);
          else next.add(index);
          return next;
        });
      };

      const invalid = draft.some(row => row.botId.trim() === '' || row.secret === '');
      const trimmedIds = draft.map(row => row.botId.trim()).filter(id => id !== '');
      const duplicate = new Set(trimmedIds).size !== trimmedIds.length;
      const saveBlocked = draft.length > 0 && (invalid || duplicate);

      const save = async () => {
        if (saveBlocked || !form.state.writable) return;
        setNotice({ kind: 'pending', text: t('saving') });
        const payload = draft.map(row => ({
          botId: row.botId.trim(),
          secret: row.secret,
          agentPreset: row.agentPreset.trim(),
          allowGroups: row.allowGroups === true,
          greeting: row.greeting,
        }));
        let ok = false;
        try {
          ok = await form.mutate([{ op: 'set', path: [t('botsField')], value: payload }], form.state.revision);
        } catch {
          ok = false;
        }
        if (ok) {
          setDirty(false);
          setNotice({ kind: 'ok', text: t('saved') });
        } else {
          setNotice({ kind: 'error', text: t('saveFailed') });
        }
      };

      return h('div', { style: styles.wrap },
        h('h4', { style: { margin: 0, fontSize: 14 } }, t('pageTitle')),
        h('p', { style: styles.hint }, t('pageHint')),
        draft.length === 0
          ? h('p', { style: styles.empty }, t('empty'))
          : h('div', { style: styles.table }, draft.map((row, index) => h('div', { key: index, style: styles.row },
            h('input', {
              style: styles.input,
              value: row.botId,
              placeholder: t('botIdPh'),
              spellCheck: false,
              onChange: (event) => updateRow(index, { botId: event.target.value }),
            }),
            h('div', { style: styles.secretBox },
              h('input', {
                style: styles.input,
                type: visible.has(index) ? 'text' : 'password',
                value: row.secret,
                placeholder: t('secretPh'),
                autoComplete: 'off',
                spellCheck: false,
                onChange: (event) => updateRow(index, { secret: event.target.value }),
              }),
              h('button', {
                style: styles.secretToggle,
                type: 'button',
                title: visible.has(index) ? t('hideSecret') : t('showSecret'),
                onClick: () => toggleSecret(index),
              }, visible.has(index) ? t('hideSecret') : t('showSecret')),
            ),
            h('input', {
              style: styles.input,
              value: row.agentPreset,
              placeholder: t('presetPh'),
              spellCheck: false,
              onChange: (event) => updateRow(index, { agentPreset: event.target.value }),
            }),
            h('label', { style: styles.checkboxBox },
              h('input', {
                type: 'checkbox',
                checked: row.allowGroups === true,
                onChange: (event) => updateRow(index, { allowGroups: event.target.checked }),
              }),
              t('colGroups'),
            ),
            h('input', {
              style: styles.input,
              value: row.greeting,
              placeholder: t('greetingPh'),
              onChange: (event) => updateRow(index, { greeting: event.target.value }),
            }),
            h('button', {
              style: styles.remove,
              type: 'button',
              onClick: () => removeRow(index),
            }, t('remove')),
          ))),
        h('div', { style: styles.toolbar },
          h('button', { style: styles.add, type: 'button', onClick: addRow }, t('add')),
          h('button', {
            style: styles.save,
            type: 'button',
            disabled: !dirty || saveBlocked,
            onClick: () => { void save(); },
          }, t('save')),
          notice === null ? null
            : h('p', { style: styles.notice, margin: 0, role: 'status' }, notice.text),
        ),
        invalid && draft.length > 0 ? h('p', { style: { ...styles.notice, margin: 0, opacity: 0.8 } }, t('invalid')) : null,
        duplicate ? h('p', { style: { ...styles.notice, margin: 0, opacity: 0.8 } }, t('duplicate')) : null,
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // The row's configuration page in the Plugins UI.
        ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
          name: 'plugins.row.config',
          key: ROW_KEY,
        }, WeComBotsConfig));
      },
    };
  },
});
