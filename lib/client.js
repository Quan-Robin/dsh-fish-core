/*
 * dsh-fish-core · DeepSeek Harness Workbench UI
 * 经典 CommonJS 模块加载规范（window.__ModuleLoader__.load），禁止顶层 import/export。
 */
(function () {
  var BASE = '/api/plugins/fish-core';
  var CSS_URL = BASE + '/ui/panel.css';
  var STYLE_ID = 'dsh-fish-core-panel-css';

  var NAV_GROUPS = [
    {
      id: 'overview',
      label: '概览',
      subs: [
        { id: 'hub', label: '今日概览' },
        { id: 'xray', label: 'Prompt X-Ray' }
      ]
    },
    {
      id: 'memory',
      label: '记忆',
      subs: [
        { id: 'inspector', label: '记忆检视' },
        { id: 'people', label: '人物与关系' },
        { id: 'recall-test', label: '检索测试' },
        { id: 'vault', label: '工作记忆与归档' },
        { id: 'persona', label: '人格与世界书' },
        { id: 'slang', label: '黑话与导入' }
      ]
    },
    {
      id: 'qq',
      label: 'QQ 通道',
      subs: [
        { id: 'channel', label: '连接与群聊' },
        { id: 'shield', label: '群学习与屏蔽' },
        { id: 'mentor', label: '模型语感陪练' },
        { id: 'surf', label: '视频学习' },
        { id: 'proactive', label: '闹钟与审批' }
      ]
    },
    {
      id: 'media',
      label: '多模态',
      subs: [
        { id: 'image', label: '本地生图' },
        { id: 'voice', label: '本地语音' }
      ]
    },
    {
      id: 'memewiki',
      label: '梗百科',
      subs: [{ id: 'dict', label: '词库与在线同步' }]
    },
    {
      id: 'system',
      label: '系统',
      subs: [{ id: 'engine', label: '向量、引擎与补丁' }]
    }
  ];

  var LIFE_NAV = [
    { id: 'fish', label: '🐋 小鱼', title: '小鱼的房间' },
    { id: 'story', label: '📖 我们的故事', title: '我们的故事' },
    { id: 'memory', label: '🧠 她记得的我', title: '她记得的我' },
    { id: 'relation', label: '💬 相处方式', title: '相处方式' },
    { id: 'settings', label: '⚙️ 设置', title: '设置与安心搬家' }
  ];

  function loadModule(require, module, exports) {
    var React = require('react');
    var h = React.createElement;

    function valueOr(value, fallback) {
      return value == null ? fallback : value;
    }

    function api(path, opts) {
      var o = opts || {};
      var init = {
        method: o.method || 'GET',
        headers: { 'content-type': 'application/json' }
      };
      if (path === '/learning/social/video' && init.method === 'POST') init.headers['x-fish-video-panel'] = '1';
      if (path.indexOf('/room/') === 0 || path === '/pursuits/fork') {
        init.headers['x-fish-room-panel'] = '1';
        init.cache = 'no-store';
      }
      if (o.body !== undefined) {
        init.body = typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
      }
      return fetch(BASE + path, init).then(function (r) {
        return r.text().then(function (txt) {
          var data;
          try {
            data = txt ? JSON.parse(txt) : {};
          } catch (_err) {
            data = { ok: false, error: txt || ('HTTP ' + r.status) };
          }
          if (!r.ok && data && !data.error) {
            data.error = 'HTTP ' + r.status;
          }
          return data;
        });
      });
    }

    var cachedCssText = null;
    function useCss() {
      var ref = React.useState(function () {
        return cachedCssText || '';
      });
      var cssText = ref[0];
      var setCssText = ref[1];
      React.useEffect(function () {
        if (cachedCssText !== null) {
          setCssText(cachedCssText);
          return;
        }
        if (typeof fetch !== 'function') return;
        var cancelled = false;
        fetch(CSS_URL, { cache: 'no-cache' })
          .then(function (res) {
            if (!res.ok) throw new Error('CSS HTTP ' + res.status);
            return res.text();
          })
          .then(function (txt) {
            cachedCssText = txt;
            if (!cancelled) setCssText(txt);
          })
          .catch(function () {});
        return function () {
          cancelled = true;
        };
      }, []);
      return cssText;
    }

    function fmtTime(ts) {
      if (!ts) return '—';
      try {
        return new Date(Number(ts)).toLocaleString('zh-CN', { hour12: false });
      } catch (_e) {
        return String(ts);
      }
    }

    function fmtBytes(n) {
      var num = Number(n || 0);
      if (num < 1024) return num + ' B';
      return (num / 1024).toFixed(1) + ' KB';
    }

    // 本地线性图标，主面板和设置页不额外加载图标库或网络字体。
    var GLYPHS = {
      overview: 'M3 4h7v7H3zM14 4h7v4h-7zM3 15h7v5H3zM14 12h7v8h-7z',
      memory: 'M12 3 2 8l10 5 10-5-10-5ZM2 12l10 5 10-5M2 16l10 5 10-5',
      qq: 'M6 18 3 21v-8a9 9 0 1 1 4 6M8 11h.5m3.25 0h.5m3.25 0h.5',
      media: 'M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4',
      memewiki: 'M12 6Q8 3 3 5v14q5-2 9 1 4-3 9-1V5q-5-2-9 1v14',
      system: 'M3 6h4m4 0h10M3 18h10m4 0h4M7 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0m6 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
      refresh: 'M20 10a8 8 0 0 0-14-3L3 10m0-5v5h5m-4 4a8 8 0 0 0 14 3l3-3m0 5v-5h-5',
      arrow: 'M4 12h16m-6-6 6 6-6 6',
      chevron: 'm9 6 6 6-6 6',
      expand: 'm7 9 5-5 5 5M7 15l5 5 5-5',
      wallet: 'M20 8V5a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15v12H5a2 2 0 0 1-2-2V6m18 6h-5a2 2 0 0 0 0 4h5z',
      pulse: 'M2 12h5l3-8 4 16 3-8h5',
      sun: 'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5M7 12a5 5 0 1 0 10 0 5 5 0 1 0-10 0',
      moon: 'M20 15a9 9 0 0 1-11-11A9 9 0 1 0 20 15Z',
      check: 'm5 12 4 4L19 6',
      alert: 'M12 7v6m0 4v.1M3 12a9 9 0 1 0 18 0 9 9 0 1 0-18 0'
    };
    function icon(name, size) {
      return h('svg', { width: size || 18, height: size || 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true', className: 'fc-icon' },
        h('path', { d: GLYPHS[name] }));
    }

    function TidalScene() {
      function shape(d, fill) { return h('path', { d: d, fill: fill }); }
      function line(d, color, width) { return h('path', { d: d, stroke: color, strokeWidth: width || 1.5, fill: 'none', strokeLinecap: 'round' }); }
      return h('svg', { className: 'fc-tide', viewBox: '0 0 510 200', preserveAspectRatio: 'xMaxYMax meet', 'aria-hidden': 'true' },
        h('circle', { cx: 388, cy: 98, r: 70, fill: 'var(--fc-sun)' }),
        line('M303 64h64m-50 6h26m85 19h61m-55 5h20M113 96h37m-23-6h32', 'var(--fc-cloud)', 3),
        line('M167 45q7-3 14 3 4-9 13-10M199 29q5 0 9 4 3-5 9-6M264 34q5-4 11 0 3-6 9-6', 'var(--fc-bird)', 2),
        shape('M0 200C87 168 97 137 139 146S204 133 266 149 353 144 396 133 475 138 510 105V200Z', 'var(--fc-horizon)'),
        shape('M28 200C106 185 137 139 204 157S272 172 337 163 430 143 510 150V200Z', 'var(--fc-sea)'),
        h('g', { transform: 'rotate(-11 274 114)' },
          shape('M349 138q22 7 38-4c27-19 18-45 35-60-17-1-29 5-33 18-7-21-21-24-41-26 5 18 11 33 33 39-7 21-35 14-56 3Z', '#15536a'),
          shape('M149 106C155 74 204 55 253 65c46 9 74 52 115 56l21 1c-21 24-80 53-144 44-59-8-101-31-96-60Z', '#17445c'),
          shape('M149 105c4-32 51-49 99-40 49 6 74 45 120 56-45 8-93-37-136-41-24-3-52-1-83 25Z', '#266780'),
          shape('M151 122q35 12 89-1c42-9 85 29 140 5-59 61-203 45-229-4Z', '#ffedd4'),
          line('M162 132q34 8 74-5m-60 14q30 3 64-8m-43 16q15 0 40-8', '#e4bd9e', 1.4),
          shape('M250 121q31 4 54 35l16 12c-27 0-59-17-70-47Z', '#0e374f'),
          shape('M250 121q39 8 70 47-30-11-70-47Z', '#23617b'),
          h('circle', { cx: 206, cy: 109, r: 4, fill: '#061f34' }), h('circle', { cx: 205, cy: 108, r: 1.3, fill: 'white' }),
          line('M175 88q11-8 26-10m6-1 9-1m80 19 7 6m-15-8 7 6', '#6799a4', 2.4)
        ),
        line('M227 73q-3-19-22-20m26 19q-3-20 10-25m-9 25q4-13 22-13', 'var(--fc-cloud)', 4),
        shape('M57 200c85-21 111-56 176-32s97 14 174-3q58-16 103 1v34Z', 'var(--fc-wave)'),
        shape('M145 200c73-53 151 18 221-12q77-32 144-8v20Z', 'var(--fc-surf)'),
        line('M132 175q41-25 91-13m23 9q37 15 70 9m51-2q48-16 71-14m-236 24q23-3 49 3m189-1h28', 'var(--fc-foam)', 2),
        [[151,149,3],[171,141,2],[132,159,2],[223,44,3],[253,48,2],[385,151,3],[377,160,2],[411,142,2],[99,184,3]].map(function (dot, i) {
          return h('circle', { key: i, cx: dot[0], cy: dot[1], r: dot[2], fill: 'var(--fc-cloud)' });
        })
      );
    }

    // ---- Native & Fallback UI Wrappers ----
    function Button(props) {
      var tone = props.tone || 'default';
      var size = props.size || 'md';
      return h(
        'button',
        {
          type: props.type || 'button',
          className: 'fc-btn',
          'aria-label': props.label,
          'aria-pressed': props.pressed,
          'data-tone': tone,
          'data-size': size,
          disabled: Boolean(props.disabled),
          onClick: props.onClick,
          title: props.title
        },
        props.children
      );
    }

    function Switch(props) {
      var checked = Boolean(props.checked);
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': props.label || '开关',
        className: 'fc-switch',
        disabled: Boolean(props.disabled),
        onClick: function () {
          if (!props.disabled && typeof props.onChange === 'function') {
            props.onChange(!checked);
          }
        }
      });
    }

    function Input(props) {
      return h('input', {
        className: 'fc-input' + (props.mono ? ' fc-mono' : ''),
        type: props.type || 'text',
        value: props.value == null ? '' : props.value,
        placeholder: props.placeholder || '',
        disabled: Boolean(props.disabled),
        style: props.width ? { maxWidth: props.width } : undefined,
        onChange: function (e) {
          props.onChange && props.onChange(e.target.value);
        },
        onKeyDown: props.onKeyDown
      });
    }

    function Area(props) {
      return h('textarea', {
        className: 'fc-area' + (props.mono ? ' fc-mono' : ''),
        value: props.value == null ? '' : props.value,
        placeholder: props.placeholder || '',
        rows: props.rows || 4,
        disabled: Boolean(props.disabled),
        onChange: function (e) {
          props.onChange && props.onChange(e.target.value);
        }
      });
    }

    function Select(props) {
      return h(
        'select',
        {
          className: 'fc-select',
          value: props.value == null ? '' : props.value,
          disabled: Boolean(props.disabled),
          style: props.width ? { maxWidth: props.width } : undefined,
          onChange: function (e) {
            props.onChange && props.onChange(e.target.value);
          }
        },
        (props.options || []).map(function (opt) {
          return h('option', { key: opt.value, value: opt.value }, opt.label);
        })
      );
    }

    function Seg(props) {
      return h(
        'div',
        { className: 'fc-seg', role: 'tablist' },
        (props.options || []).map(function (opt) {
          var active = opt.value === props.value;
          return h(
            'button',
            {
              key: opt.value,
              type: 'button',
              role: 'tab',
              'aria-selected': active ? 'true' : 'false',
              'data-active': active ? 'true' : 'false',
              className: 'fc-seg-btn',
              onClick: function () {
                props.onChange && props.onChange(opt.value);
              }
            },
            opt.label
          );
        })
      );
    }

    function Dot(props) {
      return h('span', { className: 'fc-dot', 'data-tone': props.tone || 'mute' });
    }

    function State(props) {
      return h('span', { className: 'fc-state' }, h(Dot, { tone: props.tone }), h('span', null, props.label));
    }

    function Tag(props) {
      return h('span', { className: 'fc-tag', 'data-tone': props.tone || 'default' }, props.children);
    }

    var ExpandAllContext = typeof React.createContext === 'function' ? React.createContext(false) : null;

    function Group(props) {
      var expandAll = ExpandAllContext && typeof React.useContext === 'function' ? React.useContext(ExpandAllContext) : false;
      var isCollapsible = Boolean(props.collapsible);
      var openState = React.useState(isCollapsible ? Boolean(props.defaultOpen) : true);
      var open = openState[0];
      var setOpen = openState[1];
      React.useEffect(
        function () {
          if (!isCollapsible) return;
          setOpen(expandAll ? true : Boolean(props.defaultOpen));
        },
        [expandAll, isCollapsible, props.defaultOpen]
      );
      var isOpen = isCollapsible ? open : true;
      function toggle() {
        if (isCollapsible) setOpen(!open);
      }
      return h(
        'section',
        {
          className: 'fc-group',
          'data-collapsible': isCollapsible ? 'true' : 'false',
          'data-open': isOpen ? 'true' : 'false'
        },
        (props.title || props.extra || isCollapsible) &&
          h(
            'div',
            {
              className: 'fc-group-head',
              onClick: isCollapsible ? toggle : undefined
            },
            isCollapsible
              ? h(
                  'button',
                  {
                    type: 'button',
                    className: 'fc-group-trigger',
                    'aria-expanded': isOpen ? 'true' : 'false',
                    onClick: function (e) {
                      e.stopPropagation();
                      toggle();
                    }
                  },
                  h('span', { className: 'fc-chevron', 'aria-hidden': 'true' }, icon('chevron', 16)),
                  h(
                    'div',
                    { style: { minWidth: 0, flex: '1 1 auto' } },
                    props.title &&
                      h(
                        'h3',
                        { className: 'fc-group-title' },
                        h('span', null, props.title),
                        props.badge ? h('span', { className: 'fc-group-badge' }, props.badge) : null
                      ),
                    props.desc && h('p', { className: 'fc-group-desc' }, props.desc)
                  )
                )
              : h(
                  'div',
                  { className: 'fc-group-head-main' },
                  h(
                    'div',
                    { style: { minWidth: 0, flex: '1 1 auto' } },
                    props.title &&
                      h(
                        'h3',
                        { className: 'fc-group-title' },
                        h('span', null, props.title),
                        props.badge ? h('span', { className: 'fc-group-badge' }, props.badge) : null
                      ),
                    props.desc && h('p', { className: 'fc-group-desc' }, props.desc)
                  )
                ),
            props.extra && isOpen && h('div', {
              className: 'fc-row-ctrl',
              onClick: function (e) { e.stopPropagation(); }
            }, props.extra)
          ),
        isOpen && h('div', { className: 'fc-group-body' }, props.children)
      );
    }

    function Row(props) {
      return h(
        'div',
        { className: 'fc-row' + (props.stack ? ' fc-row-stack' : '') },
        (props.label || props.help) &&
          h(
            'div',
            { className: 'fc-row-meta' },
            props.label && h('div', { className: 'fc-row-label' }, props.label),
            props.help && h('div', { className: 'fc-row-help' }, props.help)
          ),
        props.children && h('div', { className: 'fc-row-ctrl' }, props.children)
      );
    }

    function StepCapsule(props) {
      var st = React.useState(Boolean(props.defaultOpen));
      var open = st[0];
      var setOpen = st[1];
      return h(
        'div',
        { className: 'fc-step' },
        h(
          'button',
          {
            type: 'button',
            className: 'fc-step-btn',
            onClick: function () {
              setOpen(!open);
            }
          },
          h('span', null, props.title),
          h('span', { className: 'fc-tag' }, (props.badge ? props.badge + ' · ' : '') + (open ? '收起' : '展开'))
        ),
        open && h('div', { className: 'fc-step-body' }, props.children)
      );
    }

    function ConfirmButton(props) {
      var st = React.useState(false);
      var armed = st[0];
      var setArmed = st[1];
      React.useEffect(
        function () {
          if (!armed) return;
          var timer = setTimeout(function () {
            setArmed(false);
          }, 3500);
          return function () {
            clearTimeout(timer);
          };
        },
        [armed]
      );
      return h(
        Button,
        {
          tone: armed ? 'danger' : props.tone || 'default',
          size: props.size || 'sm',
          disabled: props.disabled,
          onClick: function () {
            if (!armed) {
              setArmed(true);
              return;
            }
            setArmed(false);
            props.onConfirm && props.onConfirm();
          }
        },
        armed ? props.confirmLabel || '再点一次确认' : props.label
      );
    }

    function PillEditor(props) {
      var items = Array.isArray(props.items) ? props.items : [];
      var st = React.useState('');
      var draft = st[0];
      var setDraft = st[1];
      function addOne() {
        var clean = String(draft || '').trim();
        if (!clean) return;
        var next = items.includes(clean) ? items : items.concat([clean]);
        setDraft('');
        props.onChange && props.onChange(next);
      }
      return h(
        'div',
        { className: 'fc-list', style: { width: '100%' } },
        h(
          'div',
          { className: 'fc-row-ctrl', style: { width: '100%' } },
          h(Input, {
            value: draft,
            placeholder: props.placeholder || '输入号码后回车或点击添加',
            mono: true,
            width: '260px',
            onChange: setDraft,
            onKeyDown: function (e) {
              if (e.key === 'Enter') {
                e.preventDefault();
                addOne();
              }
            }
          }),
          h(Button, { size: 'sm', onClick: addOne }, '添加')
        ),
        items.length === 0
          ? h('div', { className: 'fc-row-help' }, '暂无条目')
          : h(
              'div',
              { className: 'fc-pill-wrap' },
              items.map(function (item) {
                return h(
                  'span',
                  { key: item, className: 'fc-pill fc-mono' },
                  h('span', null, item),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fc-pill-x',
                      title: '移除',
                      onClick: function () {
                        props.onChange &&
                          props.onChange(
                            items.filter(function (x) {
                              return x !== item;
                            })
                          );
                      }
                    },
                    '×'
                  )
                );
              })
            )
      );
    }

    function HighlightText(props) {
      var text = String(props.text || '');
      var query = String(props.query || '').trim();
      if (!query) return h('span', null, text);
      var idx = text.toLowerCase().indexOf(query.toLowerCase());
      if (idx < 0) return h('span', null, text);
      return h(
        'span',
        null,
        text.slice(0, idx),
        h('mark', { className: 'fc-mark' }, text.slice(idx, idx + query.length)),
        text.slice(idx + query.length)
      );
    }

    function ErrorBoundary(props) {
      React.Component.call(this, props);
      this.state = { error: null };
    }
    ErrorBoundary.prototype = Object.create(React.Component.prototype);
    ErrorBoundary.prototype.constructor = ErrorBoundary;
    ErrorBoundary.getDerivedStateFromError = function (error) {
      return { error: error };
    };
    ErrorBoundary.prototype.render = function () {
        if (this.state.error) {
          return h(
            'div',
            { className: 'fc-page-shell' },
            h(
              'div',
              { className: 'fc-page-scroll' },
              h(
                'div',
                { className: 'fc' },
                h(
                  Group,
                  { title: '界面异常保护已拦截错误' },
                  h(
                    Row,
                    { stack: true, label: String(this.state.error.message || this.state.error) },
                    h(
                      Button,
                      {
                        tone: 'primary',
                        onClick: function () {
                          this.setState({ error: null });
                        }.bind(this)
                      },
                      '重试渲染'
                    )
                  )
                )
              )
            )
          );
        }
        return this.props.children;
    };

    // ---- Tab Views ----
    // 概览和 QQ 页共用一份轻量运行快照；轮询不刷新配置，也不扫描记忆库。
    function useQqStatus(page, syncId) {
      var snapshot = React.useState(null);
      var failed = React.useState(false);
      var requestId = React.useRef(0);
      function load() {
        var id = ++requestId.current;
        api('/qq/state').then(function (r) {
          if (requestId.current !== id) return;
          if (!r || !r.ok || !r.qq) { failed[1](true); return; }
          failed[1](false);
          snapshot[1](r);
        }).catch(function () { if (requestId.current === id) failed[1](true); });
      }
      React.useEffect(function () {
        if (!page) return;
        load();
        var timer = setInterval(function () { if (!document.hidden) load(); }, 30000);
        return function () { clearInterval(timer); requestId.current += 1; };
      }, [page, syncId]);
      return { data: snapshot[0], failed: failed[0], reload: load };
    }

    function GroupSignal(props) {
      var live = props.live || {};
      var conn = live.connection || {};
      var group = live.groupReply || {};
      var anti = live.antiBan || {};
      var quietEnd = String(group.quietEnd == null ? 7 : group.quietEnd).padStart(2, '0') + ':00';
      var quietText = '静默至 ' + quietEnd + (group.masterExempt ? '，主人除外' : '');
      var routes = {
        ready: ['接收中', group.allowedCount == null ? '接收所有未屏蔽群' : '已放行 ' + group.allowedCount + ' 个群', 'ok'],
        offline: ['未连接', '检查协议地址和 QQ 端的连接状态。', 'warn'],
        group_disabled: ['群聊未开启', '请开启群聊并指定允许回复的群。', 'mute'],
        qq_disabled: ['通道未开启', '启用 QQ 通道后才能收发消息。', 'mute'],
        no_allowed_group: ['没有可回复的群', '请添加群白名单，或检查允许的群是否已被屏蔽。', 'warn'],
        group_muted: ['群内禁言', '已放行的群均在禁言期内。', 'warn'],
        circuit_breaker_tripped: ['发送已熔断', '全部 QQ 发送已冻结。请先核实账号风险，再手动解除。', 'err'],
        paused: ['回复已暂停', '请手动恢复 QQ 自动回复。', 'warn'],
        quiet_hours: ['静默中', quietText, 'warn'],
        group_rate_limit: ['群聊限流', '本分钟发送额度已用完，等待窗口恢复。', 'warn'],
        global_rate_limit: ['通道限流', '一小时发送额度已用完，等待窗口恢复。', 'warn']
      };
      var issueLabels = {
        unknown: '送达未确认，未重发', permanent: '协议端拒绝发送', group_muted: '该群已禁言',
        retry: '发送时连接中断', generation_error: '生成失败，请检查模型与宿主会话', delivery_error: '发送或回执处理异常',
        decision_model_failed: '插话判断失败，请检查模型', decision_model_unavailable: '插话模型不可用',
        conservative_mode_throttle: '保守模式下暂停插话', interject_drifted_stale: '话题已改变，放弃插话',
        timing_silent: '当前作息不宜插话', group_pile_on: '避免跟风复读', all_repeated_or_empty: '回复为空或重复',
        S20: '表达护栏拦截', delivery_unconfirmed: '送达未确认，未重发', group_rate_limit: '群内发送限流',
        not_in_group_allowlist: '该群不在白名单', group_blocked: '该群已屏蔽', quiet_hours: '在静默时段内'
      };
      var route = props.stale ? ['未同步', '读取失败，请同步后查看群聊状态。', 'warn'] :
        routes[group.reason] || ['尚未同步', '等待群聊状态', 'mute'];
      var issue = group.lastIssue;
      var issueText = issue && issue.at > group.lastSentAt && issueLabels[issue.reason];
      var badge = route[2];
      var description = route[1];
      if (!props.stale && group.reason === 'ready') {
        description += ' · ' + (props.mode || '等待新消息');
        if (issueText) badge = 'warn';
      }
      if (anti.tripped && group.quiet) description += ' ' + quietText + '。';
      var breaker = anti.breaker || {};
      var code = /^-?\d{1,6}$/.test(String(breaker.lastRetcode)) ? ' · 返回码 ' + breaker.lastRetcode : '';
      return h('section', { className: 'fc-signal', 'data-tone': badge, 'aria-label': '群聊收发状态' },
        h('div', { className: 'fc-signal-line' },
          h('span', { className: 'fc-signal-icon' }, icon(badge === 'err' ? 'alert' : 'qq', 22)),
          h('div', { className: 'fc-signal-info' },
            h('div', { className: 'fc-signal-heading' }, h('strong', null, 'QQ 群聊'), h(Dot, { tone: badge }), h('span', null, route[0])),
            h('p', null, description),
            props.detail && anti.tripped && Boolean(breaker.trippedAt) && h('p', { className: 'fc-issue' },
              '熔断时间：' + fmtTime(breaker.trippedAt) + code),
            issueText && h('p', { className: 'fc-issue' }, '最近情况：' + issueText + ' · ' + fmtTime(issue.at))
          ),
          props.actions
        ),
        props.detail && h('div', { className: 'fc-signal-stats' },
          h('div', null, h('small', null, '通道连接'), h('strong', null, conn.connected ? '已连接' : '未连接', conn.activeRole === 'backup' && ' · 备用')),
          h('div', null, h('small', null, '本次运行 · 最近接收'), h('strong', null, fmtTime(group.lastInboundAt))),
          h('div', null, h('small', null, '本次运行 · 最近发送回执'), h('strong', null, fmtTime(group.lastSentAt))),
          h('div', null, h('small', null, 'QQ 待发队列'), h('strong', null, String(live.outboxQueued || 0) + ' 条'))
        )
      );
    }

    function Stat(props) {
      return h('div', { className: 'fc-bento-card' },
        h('span', { className: 'fc-stat-name' }, icon(props.icon, 16), props.label),
        h('strong', { className: 'fc-bento-val' }, props.value),
        h('span', { className: 'fc-bento-sub' }, props.note));
    }

    function OverviewHubTab(props) {
      var st = props.status || {};
      var cfg = props.config || {};
      var models = cfg.models || st.models || {};
      var usage = st.usage || {};
      var emb = st.embedding || {};
      var memStat = st.memory || {};
      var qq = st.qq || {};
      var liveQq = props.qqStatus.data || qq;
      var mw = st.memewiki || {};
      var learn = st.learning || {};
      var persona = cfg.persona || {};
      var cfgMem = cfg.memory || {};
      var cfgExpr = cfg.expression || {};

      var cfgTools = cfg.tools || {};
      var cfgTypo = cfgExpr.typo || {};
      var healthState = React.useState(null);
      var health = healthState[0];
      var setHealth = healthState[1];
      React.useEffect(function () {
        api('/metrics/health').then(function (r) {
          setHealth(r && r.ok ? r : null);
        }).catch(function () { setHealth(null); });
      }, [props.syncId]);
      var lifeState = React.useState(null);
      var life = lifeState[0];
      var setLife = lifeState[1];
      var replayState = React.useState(null);
      var lifeReplay = replayState[0];
      var setLifeReplay = replayState[1];
      var lifeBusyState = React.useState(false);
      var lifeBusy = lifeBusyState[0];
      var setLifeBusy = lifeBusyState[1];
      var draftState = React.useState({ drafts: [], shareGate: {} });
      var draftBox = draftState[0];
      var setDraftBox = draftState[1];
      var privState = React.useState([]);
      var privEvents = privState[0];
      var setPrivEvents = privState[1];
      var bodyDetailState = React.useState(null);
      var bodyDetail = bodyDetailState[0];
      var setBodyDetail = bodyDetailState[1];
      var epsState = React.useState({ openEpisodes: [], recentEpisodes: [] });
      var episodesData = epsState[0];
      var setEpisodesData = epsState[1];
      function loadLifeStatus() {
        api('/life/status').then(function (r) {
          setLife(r && r.ok ? r : null);
        }).catch(function () { setLife(null); });
        api('/life/draftbox?limit=8').then(function (r) {
          if (r && r.ok) setDraftBox({ drafts: r.drafts || [], shareGate: r.shareGate || {} });
        });
        api('/life/private?limit=6').then(function (r) {
          if (r && r.ok) setPrivEvents(r.entries || []);
        });
        api('/body/state').then(function (r) {
          if (r && r.ok) setBodyDetail(r);
        });
        api('/affect/episodes?ownerId=user:master').then(function (r) {
          if (r && r.ok) setEpisodesData({ openEpisodes: r.openEpisodes || [], recentEpisodes: r.recentEpisodes || [] });
        });
      }
      React.useEffect(loadLifeStatus, [props.syncId]);
      var mState = React.useState({
        strategy: models.strategy || 's5_hybrid',
        provider: models.provider || 'deepseek',
        privateModel: models.privateModel || 'deepseek-flash',
        flashModel: models.flashModel || 'deepseek-flash',
        useProInGroup: models.useProInGroup === true,
        reasoningEffort: models.reasoningEffort || 'high',
        groupReasoningEffort: models.groupReasoningEffort || '',
        recallPolicy: cfgMem.recallPolicy || 'balanced',
        frictionEnabled: cfgExpr.frictionEnabled !== false,
        softenPunctuation: cfgExpr.softenPunctuation === true,
        readability: cfgExpr.readability || 'standard',
        typoEnabled: cfgTypo.enabled !== false,
        firstPersonStatic: persona.firstPersonStatic !== false,
        allowHostToolsForMaster: cfgTools.allowHostToolsForMaster !== false
      });
      var modelForm = mState[0];
      var setModelForm = mState[1];
      React.useEffect(
        function () {
          setModelForm({
            strategy: models.strategy || 's5_hybrid',
            provider: models.provider || 'deepseek',
            privateModel: models.privateModel || 'deepseek-flash',
            flashModel: models.flashModel || 'deepseek-flash',
            useProInGroup: models.useProInGroup === true,
            reasoningEffort: models.reasoningEffort || 'high',
            groupReasoningEffort: models.groupReasoningEffort || '',
            recallPolicy: cfgMem.recallPolicy || 'balanced',
            frictionEnabled: cfgExpr.frictionEnabled !== false,
            softenPunctuation: cfgExpr.softenPunctuation === true,
            readability: cfgExpr.readability || 'standard',
            typoEnabled: cfgTypo.enabled !== false,
            firstPersonStatic: persona.firstPersonStatic !== false,
            allowHostToolsForMaster: cfgTools.allowHostToolsForMaster !== false
          });
        },
        [models.strategy, models.provider, models.privateModel, models.flashModel, models.useProInGroup, models.reasoningEffort, models.groupReasoningEffort, cfgMem.recallPolicy, cfgExpr.frictionEnabled, cfgExpr.softenPunctuation, cfgExpr.readability, cfgTypo.enabled, persona.firstPersonStatic, cfgTools.allowHostToolsForMaster]
      );

      var prefixChars = String(persona.corePrompt || '').length + String(persona.voiceRules || '').length;
      var prefixPct = Math.min(100, Math.round((prefixChars / 1200) * 100));
      var gateReady = st.gate && st.gate.phase === 'ready';
      var shieldedTotal = learn.shieldedCount !== undefined ? learn.shieldedCount : ((learn.manualShielded || 0) + (learn.autoShielded || 0));
      var activeAtoms = valueOr(valueOr(memStat.activeAtoms, emb.coverage && emb.coverage.activeAtoms), 0);
      var vecIndexed = valueOr(valueOr(memStat.vecIndexed, emb.coverage && emb.coverage.vecIndexed), 0);
      var plat = st.platform || {};
      var usageBreakdown = Array.isArray(usage.breakdown) ? usage.breakdown : [];
      var hitPct = Math.min(100, Math.round(Number(usage.cacheHitRate || 0) * 100));
      var embMode = emb.mode || 'auto';
      var embModeLabel = embMode === 'disabled' || !emb.enabled
        ? '纯 BM25 轻量模式'
        : (embMode === 'ollama' ? 'Ollama 向量' : (embMode === 'remote_api' ? '远程 Embedding API' : '本地 18082 / 自动'));

      var counts = health && health.summary;
      var overviewName = persona.name || '小鱼';
      return h(React.Fragment, null,
        h('section', { className: 'fc-hero' },
          h(TidalScene),
          h('div', { className: 'fc-hero-copy' },
            h('div', { className: 'fc-hero-meta' }, icon(life && life.isAsleep ? 'moon' : 'sun', 16),
              life ? (life.isAsleep ? '睡眠中' : '清醒中') : '生活节律',
              life && life.body && '  ·  体力 ' + Math.round((life.body.energy || 0) * 100) + '%',
              life && '  ·  困意 ' + Math.round((life.sleepPressure || 0) * 100) + '%'),
            h('h2', { className: 'fc-hero-title' }, overviewName + '的今天'),
            h('button', { type: 'button', className: 'fc-hero-link', onClick: function () { props.onNavigate('memory', 'persona'); } },
              '人格工坊', icon('arrow', 15))
          )
        ),
        h(DesktopProactiveBanner, { toast: props.toast }),
        h(GroupSignal, { live: liveQq, stale: props.qqStatus.failed, mode: liveQq.connection && liveQq.connection.connected ? '通道已连接' : '', actions: h(Button, { size: 'sm', onClick: function () { props.onNavigate('qq', 'channel'); } }, '管理群聊', icon('arrow', 15)) }),
        h('div', { className: 'fc-bento-grid' },
          h(Stat, { icon: 'memory', label: '有效记忆', value: props.status ? Number(activeAtoms).toLocaleString() : '—', note: '已向量化 ' + vecIndexed + ' 条' }),
          h(Stat, { icon: 'memewiki', label: '梗百科', value: props.status ? Number(mw.total || 0).toLocaleString() : '—', note: '群学习 · ' + (learn.learnedTerms || 0) + ' 条黑话' }),
          h(Stat, { icon: 'wallet', label: '今日花费', value: st.usage ? '¥' + Number(usage.totalCostCny || 0).toFixed(4) : '—', note: '共调用 ' + (usage.totalCalls || 0) + ' 次' }),
          h(Stat, { icon: 'pulse', label: '缓存命中率', value: st.usage ? hitPct + '%' : '—', note: '输入 ' + Number(usage.totalInputTokens || 0).toLocaleString() + ' tokens' })
        ),
        h('div', { className: 'fc-section-title' }, h('h2', null, '运行与调节'),
          counts && h(State, { tone: counts.red ? 'err' : counts.yellow ? 'warn' : 'ok',
            label: counts.red ? counts.red + ' 项异常' : counts.yellow ? counts.yellow + ' 项需关注' : '健康检查正常' })),
        h(Group, { title: '用量与运行明细', badge: embModeLabel, collapsible: true, defaultOpen: false },
          h(Row, { label: '宿主与人格', help: (plat.label || 'DSH') + (plat.arch ? ' · ' + plat.arch : '') + ' · 称呼：' + (persona.masterName || '主人') },
            h(State, { tone: gateReady ? 'ok' : 'warn', label: gateReady ? '宿主就绪' : '等待宿主' }),
            h(Tag, null, persona.presetId === 'custom_forged' ? '自定义人格' : '默认鲸鱼娘'),
            h(Tag, null, persona.styleMode || 'natural'),
            h(Tag, { tone: prefixChars > 1200 ? 'warn' : 'default' }, '静态前缀 ' + prefixChars + ' / 1200 字')),
          h(Row, { label: 'QQ 与学习', help: '屏蔽 ' + (qq.groupBlockCount || 0) + ' 个群、' + (qq.userBlockCount || 0) + ' 位用户，识别并屏蔽其他鱼 ' + shieldedTotal + ' 个' },
            h(Tag, null, '群学习记忆 ' + (learn.learnedMemories || 0)),
            h(Tag, null, '待发 ' + (liveQq.outboxQueued || 0)),
            h(Button, { size: 'sm', onClick: function () { props.onNavigate('qq', 'shield'); } }, '查看群学习')),
          h(Row, { label: '记忆检索', help: '关系边 ' + (memStat.graphEdges || 0) + ' · 向量 ' + vecIndexed + ' / ' + activeAtoms },
            h(State, { tone: emb.lastProbe && emb.lastProbe.ok ? 'ok' : 'accent',
              label: emb.lastProbe && emb.lastProbe.ok ? '混合检索 · ' + (emb.lastProbe.dim || 1024) + ' 维' : 'BM25 检索' }),
            st.reranker && h(Tag, null, st.reranker.onnxReady && st.reranker.vocabReady ? 'Kurolace INT8 就绪' : '精排未就绪'),
            h(Button, { size: 'sm', onClick: function () { props.onNavigate('memory', 'inspector'); } }, '记忆检视'),
            h(Button, { size: 'sm', onClick: function () { props.onNavigate('memory', 'vault'); } }, '工作记忆'),
            h(Button, { size: 'sm', onClick: function () { props.onNavigate('system', 'engine'); } }, '配置向量'),
            (!emb.lastProbe || !emb.lastProbe.ok) &&
              emb.enabled !== false &&
              embMode !== 'disabled' &&
              (!plat.id || plat.id !== 'android') &&
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () {
                    props.toast('正在拉起 18082 并探活…', 'ok');
                    api('/embedding/probe', { method: 'POST', body: { autoStart: true } }).then(function (r) {
                      props.toast(
                        r && r.ok
                          ? '向量服务已就绪 (' + (r.dim || '') + '维)'
                          : (r && (r.detail || (r.ensured && r.ensured.error) || r.error)) || '未检测到本地向量服务，当前由纯 BM25 接管',
                        r && r.ok ? 'ok' : 'warn'
                      );
                      props.onRefresh();
                    });
                  }
                },
                '探活向量'
              )
          ),
          h(Row, { label: '今日用量', help: '含聊天和后台任务 · 命中 ' + Number(usage.totalCacheReadTokens || 0).toLocaleString() +
            ' / 未命中 ' + Number((usage.uncachedInputTokens != null ? usage.uncachedInputTokens : Math.max(0, (usage.totalInputTokens || 0) - (usage.totalCacheReadTokens || 0)))).toLocaleString() +
            ' · 输出 ' + Number(usage.totalOutputTokens || 0).toLocaleString() },
            h(Tag, null, usage.isPeakNow ? '高峰全价' : '谷价 5 折'),
            h(ConfirmButton, {
                  label: '重置今日统计',
                  confirmLabel: '确认清空今日记录',
                  onConfirm: function () {
                    api('/usage/reset', { method: 'POST', body: {} }).then(function (r) {
                      if (r && r.ok) {
                        props.toast('已重置今日费用与缓存统计', 'ok');
                        props.onRefresh();
                      }
                    });
                  }
                })
          ),
          usageBreakdown.length > 0 &&
              h(
                StepCapsule,
                { title: '展开按模型 × 任务费用明细', badge: usageBreakdown.length + ' 项' },
                h(
                  'div',
                  { className: 'fc-list' },
                  usageBreakdown.map(function (br, bidx) {
                    var brIn = Number(br.input_tokens || 0);
                    var brHit = Number(br.cache_read_tokens || 0);
                    var brRate = brIn > 0 ? Math.min(100, Math.round((brHit / brIn) * 100)) : 0;
                    return h(
                      'div',
                      { key: 'ub-' + bidx, className: 'fc-item-head' },
                      h(
                        'div',
                        { className: 'fc-row-ctrl' },
                        h(Tag, { tone: 'accent' }, br.model),
                        h(Tag, null, br.task_type),
                        h('span', { className: 'fc-row-help' }, br.calls + '次 · 命中' + brRate + '%')
                      ),
                      h('strong', { className: 'fc-mono' }, '¥' + Number(br.cost_cny || 0).toFixed(4))
                    );
                  })
                )
              )
        ),
        h(
          Group,
          {
            title: '对话模型与表达',
            desc: '配置私聊和群聊模型、思考深度、记忆召回与说话方式。',
            collapsible: true,
            defaultOpen: false,
            badge: (modelForm.strategy || 's5_hybrid') + ' · ' + (modelForm.recallPolicy || 'balanced'),
            extra: h(
              Button,
              {
                tone: 'primary',
                size: 'sm',
                onClick: function () {
                  props.onSaveConfig(
                    {
                      models: {
                        strategy: modelForm.strategy,
                        provider: modelForm.provider,
                        privateModel: modelForm.privateModel,
                        flashModel: modelForm.flashModel,
                        useProInGroup: modelForm.useProInGroup,
                        reasoningEffort: modelForm.reasoningEffort,
                        groupReasoningEffort: modelForm.groupReasoningEffort
                      },
                      memory: { recallPolicy: modelForm.recallPolicy },
                      persona: { firstPersonStatic: modelForm.firstPersonStatic },
                      expression: {
                        frictionEnabled: modelForm.frictionEnabled,
                        softenPunctuation: modelForm.softenPunctuation,
                        readability: modelForm.readability,
                        typo: Object.assign({}, cfgExpr.typo || {}, { enabled: modelForm.typoEnabled })
                      },
                      tools: {
                        allowHostToolsForMaster: modelForm.allowHostToolsForMaster
                      }
                    },
                    '模型路由与表达策略已保存'
                  );
                }
              },
              '保存策略'
            )
          },
          h(
            Row,
            { label: '路由模式', help: 'S5 混合路由默认全栈走 DeepSeek Flash，按私聊 / 群聊 / 后台任务自动调节思考深度（可按需切 Pro）；全量 Flash 则统一走轻量档' },
            h(Seg, {
              value: modelForm.strategy,
              options: [
                { value: 's5_hybrid', label: 'S5 混合分流' },
                { value: 'flash_only', label: '全量 Flash 省钱' }
              ],
              onChange: function (v) {
                setModelForm(Object.assign({}, modelForm, { strategy: v }));
              }
            })
          ),
          h(
            Row,
            { label: '服务商 (provider) 与模型映射' },
            h(Input, {
              value: modelForm.provider,
              mono: true,
              width: '170px',
              placeholder: 'deepseek-account',
              onChange: function (v) {
                setModelForm(Object.assign({}, modelForm, { provider: v }));
              }
            }),
            h(Input, {
              value: modelForm.privateModel,
              mono: true,
              width: '190px',
              placeholder: 'privateModel',
              onChange: function (v) {
                setModelForm(Object.assign({}, modelForm, { privateModel: v }));
              }
            }),
            h(Input, {
              value: modelForm.flashModel,
              mono: true,
              width: '190px',
              placeholder: 'flashModel',
              onChange: function (v) {
                setModelForm(Object.assign({}, modelForm, { flashModel: v }));
              }
            })
          ),
          h(
            Row,
            { label: '对话思考深度 (reasoningEffort)', help: '默认 high，保持模型原生 256K 输出预算不压小，避免把草稿直接发进 QQ；后台记忆提炼与插话判定始终非思考' },
            h(Seg, {
              value: modelForm.reasoningEffort,
              options: [
                { value: 'max', label: 'max (最强)' },
                { value: 'high', label: 'high (默认)' },
                { value: 'medium', label: 'medium' },
                { value: 'low', label: 'low' },
                { value: 'off', label: 'off (关闭)' }
              ],
              onChange: function (v) {
                setModelForm(Object.assign({}, modelForm, { reasoningEffort: v }));
              }
            })
          ),
          h(
            Row,
            { label: '群聊独立思考深度 (groupReasoningEffort)', help: '留空则继承上方设置；群聊跑 DeepSeek Flash 时建议保持 high 或 max，确保持续进入隐藏思考' },
            h(Seg, {
              value: modelForm.groupReasoningEffort,
              options: [
                { value: '', label: '继承主设置' },
                { value: 'max', label: 'max' },
                { value: 'high', label: 'high' },
                { value: 'medium', label: 'medium' },
                { value: 'low', label: 'low' },
                { value: 'off', label: 'off' }
              ],
              onChange: function (v) {
                setModelForm(Object.assign({}, modelForm, { groupReasoningEffort: v }));
              }
            })
          ),
          h(
            Row,
            { stack: true, label: '记忆召回策略 (recallPolicy) 与反八股微调' },
            h(Seg, {
              value: modelForm.recallPolicy,
              options: [
                { value: 'strict', label: '严格降噪 strict' },
                { value: 'balanced', label: '均衡 balanced' },
                { value: 'exhaustive', label: '广泛兜底 exhaustive' }
              ],
              onChange: function (v) {
                setModelForm(Object.assign({}, modelForm, { recallPolicy: v }));
              }
            }),
            h(
              'div',
              { className: 'fc-ctrl-grid' },
              h(
                'div',
                { className: 'fc-ctrl-tile' },
                h('span', { className: 'fc-ctrl-tile-label' }, '分寸摩擦力'),
                h(Switch, {
                  label: '分寸摩擦力',
                  checked: modelForm.frictionEnabled,
                  onChange: function (v) {
                    setModelForm(Object.assign({}, modelForm, { frictionEnabled: v }));
                  }
                })
              ),
              h(
                'div',
                { className: 'fc-ctrl-tile' },
                h('span', { className: 'fc-ctrl-tile-label' }, '柔化书面标点'),
                h(Switch, {
                  label: '柔化书面标点',
                  checked: modelForm.softenPunctuation,
                  onChange: function (v) {
                    setModelForm(Object.assign({}, modelForm, { softenPunctuation: v }));
                  }
                })
              ),
              h(
                'div',
                { className: 'fc-ctrl-tile' },
                h('span', { className: 'fc-ctrl-tile-label' }, '群聊用主模型'),
                h(Switch, {
                  label: '群聊用主模型',
                  checked: modelForm.useProInGroup,
                  onChange: function (v) {
                    setModelForm(Object.assign({}, modelForm, { useProInGroup: v }));
                  }
                })
              ),
              h(
                'div',
                { className: 'fc-ctrl-tile' },
                h('span', { className: 'fc-ctrl-tile-label' }, '对主人开放宿主工具'),
                h(Switch, {
                  label: '对主人开放基础宿主工具（仍禁编程/终端工具）',
                  checked: modelForm.allowHostToolsForMaster,
                  onChange: function (v) {
                    setModelForm(Object.assign({}, modelForm, { allowHostToolsForMaster: v }));
                  }
                })
              ),
              h(
                'div',
                { className: 'fc-ctrl-tile' },
                h('span', { className: 'fc-ctrl-tile-label' }, '拟真手误自纠'),
                h(Switch, {
                  label: '拟真手误自纠',
                  checked: modelForm.typoEnabled,
                  onChange: function (v) {
                    setModelForm(Object.assign({}, modelForm, { typoEnabled: v }));
                  }
                })
              ),
              h(
                'div',
                { className: 'fc-ctrl-tile' },
                h('span', { className: 'fc-ctrl-tile-label' }, '第一人称“我”人设'),
                h(Switch, {
                  label: '第一人称“我”人设',
                  checked: modelForm.firstPersonStatic,
                  onChange: function (v) {
                    setModelForm(Object.assign({}, modelForm, { firstPersonStatic: v }));
                  }
                })
              )
            )
          ),
          h(
            Row,
            { label: '可读性偏好 (readability)', help: '调节日常书面/语音感表达密度；不会影响真实口语自然度' },
            h(Seg, {
              value: modelForm.readability,
              options: [
                { value: 'standard', label: '自然默认' },
                { value: 'clear', label: '清晰利落' },
                { value: 'voice_friendly', label: '语音口述友好' }
              ],
              onChange: function (v) {
                setModelForm(Object.assign({}, modelForm, { readability: v }));
              }
            })
          ),
          h(
            Row,
            {
              label: '静态人设前缀体积 (' + prefixChars + ' / 1200 字)',
              help: '保持在 1200 字以内以最大化 Prompt 缓存命中率'
            },
            h(
              'div',
              { style: { width: '220px' } },
              h(
                'div',
                { className: 'fc-bar-track' },
                h('div', {
                  className: 'fc-bar-fill',
                  'data-tone': prefixChars > 1200 ? 'err' : prefixChars > 950 ? 'warn' : 'ok',
                  style: { width: prefixPct + '%' }
                })
              )
            )
          )
        ),
        h(
          Group,
          {
            title: '系统 13 项健康红绿灯与 7 日在场预算 (F1–F22)',
            desc: '持续监测记忆沉默、FP-Gate 拒答率、KV 缓存一致性、八股回潮与回复多样性熵',
            collapsible: true,
            defaultOpen: false,
            badge: health && health.summary
              ? (health.summary.green + '绿/' + health.summary.yellow + '黄/' + health.summary.red + '红')
              : '实时遥测',
            extra: h(
              Button,
              {
                size: 'sm',
                onClick: function () {
                  api('/metrics/health').then(function (r) {
                    if (r && r.ok) setHealth(r);
                  });
                }
              },
              '刷新指标'
            )
          },
          health && health.lights
            ? h(
                React.Fragment,
                null,
                h(
                  'div',
                  { className: 'fc-health-grid' },
                  Object.keys(health.lights).map(function (key) {
                    var lv = health.lights[key];
                    var tone = lv === 'red' ? 'err' : lv === 'yellow' ? 'warn' : 'ok';
                    return h(
                      'div',
                      { key: key, className: 'fc-health-item' },
                      h('span', { className: 'fc-health-name fc-mono' }, key),
                      h(Tag, { tone: tone }, lv === 'green' ? '正常' : lv === 'yellow' ? '预警' : '异常')
                    );
                  })
                ),
                h(
                  Row,
                  { label: '7 日在场预算与回复熵', help: '防止高频主动轰炸导致压迫感，同时监测长短句与起手式是否塌缩' },
                  health.presenceBudget &&
                    h(Tag, { tone: 'accent' }, '近 7 天主动 ' + (health.presenceBudget.usedLast7d || 0) + ' / ' + (health.presenceBudget.weeklyCap || 21)),
                  health.metrics &&
                    health.metrics.replyEntropy &&
                    h(Tag, { tone: (health.metrics.replyEntropy.entropy || 1) < 0.68 ? 'warn' : 'ok' }, '2-gram 熵=' + Number(health.metrics.replyEntropy.entropy || 0).toFixed(2))
                ),
                h(
                  Row,
                  { label: '活跃情绪余波 (' + (episodesData.openEpisodes || []).length + ' 项)' },
                  (episodesData.openEpisodes || []).length === 0
                    ? h(Tag, { tone: 'ok' }, '当前心情已平复')
                    : (episodesData.openEpisodes || []).slice(0, 3).map(function (ep) {
                        return h(Tag, { key: ep.id, tone: 'warn' }, (ep.felt_label || ep.occ_emotion) + ' · ' + (ep.regulation_strategy || 'discharge'));
                      }),
                  (episodesData.openEpisodes || []).length > 0 &&
                    h(
                      Button,
                      {
                        size: 'sm',
                        onClick: function () {
                          api('/affect/episodes/resolve', { method: 'POST', body: { ownerId: 'user:master' } }).then(function (r) {
                            if (r && r.ok) {
                              props.toast('已抚平当前情绪余波');
                              loadLifeStatus();
                            }
                          });
                        }
                      },
                      '抚平余波'
                    )
                )
              )
            : h('div', { className: 'fc-empty' }, '正在加载 13 项健康遥测指标…')
        ),
        h(
          Group,
          {
            title: '仿生自主生活与昼夜节律',
            desc: '查看睡眠、好奇心与社交意愿，回放一天的活动。',
            collapsible: true,
            defaultOpen: false,
            badge: life ? (life.isAsleep ? '睡眠中' : '清醒 · 困意 ' + Math.round((life.sleepPressure || 0) * 100) + '%') : '仿生节律',
            extra: h(
              'div',
              { className: 'fc-row-ctrl' },
              h(
                Button,
                {
                  size: 'sm',
                  disabled: lifeBusy,
                  onClick: function () {
                    setLifeBusy(true);
                    api('/life/tick', { method: 'POST', body: { dtMinutes: 15 } })
                      .then(function (r) {
                        if (r && r.ok && r.status) {
                          setLife(r.status);
                          props.toast('已完成 15 分钟仿生节律步进');
                        } else {
                          props.toast((r && r.error) || '步进失败', 'err');
                        }
                      })
                      .finally(function () { setLifeBusy(false); });
                  }
                },
                lifeBusy ? '步进中…' : '推进一步'
              ),
              h(
                Button,
                {
                  size: 'sm',
                  tone: 'primary',
                  disabled: lifeBusy,
                  onClick: function () {
                    setLifeBusy(true);
                    api('/life/replay', { method: 'POST', body: { seed: 42, stepMin: 15 } })
                      .then(function (r) {
                        if (r && r.ok && r.replay) {
                          setLifeReplay(r.replay);
                          props.toast('已完成 24h 确定性回放');
                        } else {
                          props.toast((r && r.error) || '回放失败', 'err');
                        }
                      })
                      .finally(function () { setLifeBusy(false); });
                  }
                },
                '24h 回放自检'
              )
            )
          },
          life
            ? h(
                React.Fragment,
                null,
                h(
                  Row,
                  { label: '当前节律与 DMN' },
                  h(Tag, { tone: life.isAsleep ? 'accent' : 'ok' }, life.isAsleep ? '睡眠态' : '清醒态'),
                  h(Tag, null, '困意 ' + Math.round((life.sleepPressure || 0) * 100) + '%'),
                  h(Tag, null, '欠眠 ' + Math.round((life.sleepDebt || 0) * 100) + '%'),
                  h(Tag, null, 'DMN ' + Math.round((life.dmnCharge || 0) * 100) + '%'),
                  h(Tag, null, '私生活 ' + (life.privateCount || 0) + ' 条')
                ),
                life.drives &&
                  h(
                    Row,
                    { label: '四驱力分布' },
                    h(Tag, null, '好奇 ' + Math.round((life.drives.curiosity || 0) * 100) + '%'),
                    h(Tag, null, '社交 ' + Math.round((life.drives.social || 0) * 100) + '%'),
                    h(Tag, null, '表达 ' + Math.round((life.drives.expression || 0) * 100) + '%'),
                    h(Tag, null, '休憩 ' + Math.round((life.drives.rest || 0) * 100) + '%')
                  ),
                lifeReplay &&
                  h(Row, { stack: true, label: '24h 确定性回放指标 (idleRatio=' + lifeReplay.idleRatio + ', 矛盾=' + lifeReplay.contradictions + ')' }, h('pre', { className: 'fc-code' }, JSON.stringify(lifeReplay, null, 2))),
                h(
                  Row,
                  { label: '分享草稿箱 (' + (draftBox.drafts || []).length + ' 条) & 私生活碎片 (' + privEvents.length + ' 条)' },
                  h(Tag, null, '就绪/总草稿 ' + (draftBox.drafts || []).length),
                  h(Tag, null, '私生活记录 ' + privEvents.length + ' 条'),
                  h(
                    Button,
                    {
                      size: 'sm',
                      onClick: function () {
                        api('/life/draftbox/feedback', { method: 'POST', body: { negative: true } }).then(function (r) {
                          if (r && r.ok) {
                            props.toast('已触发分享草稿箱 24h 静默降频');
                            loadLifeStatus();
                          }
                        });
                      }
                    },
                    '静默草稿 24h'
                  ),
                  privEvents[0] &&
                    h(
                      Button,
                      {
                        size: 'sm',
                        onClick: function () {
                          api('/life/private/inquire', { method: 'POST', body: { id: privEvents[0].id } }).then(function (r) {
                            if (r && r.ok) {
                              props.toast((r.deflected ? '[俏皮岔开] ' : '[含糊回应] ') + (r.replyHint || ''));
                              loadLifeStatus();
                            }
                          });
                        }
                      },
                      '追问私密碎片'
                    )
                )
              )
            : h('div', { className: 'fc-empty' }, '展开或点击右上角按钮读取当前仿生生活状态')
        ),
        h(
          Group,
          {
            title: '身体状态',
            desc: '查看体力、饥饿和冷暖等状态对回复的影响。',
            collapsible: true,
            defaultOpen: false,
            badge: life && life.body ? ('体力 ' + Math.round((life.body.energy || 0) * 100) + '%') : 'body_state',
            extra: h(
              'div',
              { className: 'fc-row-ctrl' },
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () {
                    api('/body/action', { method: 'POST', body: { action: 'meal' } }).then(function (r) {
                      if (r && r.ok) { props.toast('已记录好好干饭'); loadLifeStatus(); }
                    });
                  }
                },
                '干饭'
              ),
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () {
                    api('/body/action', { method: 'POST', body: { action: 'rest', hours: 7 } }).then(function (r) {
                      if (r && r.ok) { props.toast('已记录充足休息'); loadLifeStatus(); }
                    });
                  }
                },
                '休息'
              ),
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () {
                    api('/body/action', { method: 'POST', body: { action: 'cycle' } }).then(function (r) {
                      if (r && r.ok) { props.toast('已切换生理周期模式'); loadLifeStatus(); }
                    });
                  }
                },
                '周期'
              ),
              h(
                Button,
                { size: 'sm', onClick: loadLifeStatus },
                '刷新体征'
              )
            )
          },
          life && life.body
            ? h(
                React.Fragment,
                null,
                h(
                  Row,
                  { label: '实时生理读数' },
                  h(Tag, { tone: (life.body.energy || 0) < 0.3 ? 'warn' : 'ok' }, '体力 ' + Math.round((life.body.energy || 0) * 100) + '%'),
                  h(Tag, { tone: (life.body.hunger || 0) > 0.7 ? 'warn' : 'ok' }, '饥饿 ' + Math.round((life.body.hunger || 0) * 100) + '%'),
                  h(Tag, null, '寒意 ' + Math.round((life.body.cold || 0) * 100) + '%'),
                  h(Tag, null, '健康 ' + Math.round((life.body.health || 1) * 100) + '%'),
                  h(Tag, null, '轻病阶段: ' + (life.body.illness_stage || 'none')),
                  h(Tag, null, '周期: ' + (life.body.cycle_enabled ? ('第' + (life.body.cycle_day || 1) + '天') : '关闭'))
                ),
                bodyDetail && bodyDetail.modifiers &&
                  h(
                    Row,
                    { label: '生理有界调制量' },
                    h(Tag, null, '语速×' + bodyDetail.modifiers.delayScale),
                    h(Tag, null, '字数×' + bodyDetail.modifiers.lenScale),
                    h(Tag, null, '手误率 ' + bodyDetail.modifiers.typoRate),
                    h(Tag, null, '表情系数 ' + bodyDetail.modifiers.emojiP)
                  )
              )
            : h('div', { className: 'fc-empty' }, '正在读取持久化体征数据…')
        ),
        h(SharedSpaceDrawer, { toast: props.toast }),
        h(TimelineProactiveDrawer, { toast: props.toast }),
        h(CoWatchDrawer, { toast: props.toast })
      );
    }

    function DesktopProactiveBanner(props) {
      var listState = React.useState([]);
      var items = listState[0];
      var setItems = listState[1];

      function loadPending() {
        api('/proactive/desktop/pending?ownerId=user:master&channelId=dsh:main').then(function (r) {
          if (r && r.ok && Array.isArray(r.items)) setItems(r.items);
        });
      }
      React.useEffect(loadPending, []);

      if (!items || items.length === 0) return null;
      var first = items[0];
      return h(
        Group,
        {
          title: '桌面待触达主动消息 (' + items.length + ' 条)',
          desc: 'Track B 可重规划主动时间线投递到当前桌面端，收下后即标记已消费',
          badge: '待读 ' + items.length,
          extra: h(
            'div',
            { className: 'fc-row-ctrl' },
            h(
              Button,
              {
                size: 'sm',
                tone: 'primary',
                onClick: function () {
                  api('/proactive/desktop/consume', { method: 'POST', body: { ownerId: 'user:master', channelId: first.channelId || 'dsh:main', id: first.id } }).then(function (r) {
                    if (r && r.ok) {
                      props.toast('已收下该条主动消息');
                      loadPending();
                    }
                  });
                }
              },
              '收下已读'
            ),
            h(
              Button,
              {
                size: 'sm',
                onClick: function () {
                  api('/proactive/desktop/cleanup', { method: 'POST', body: {} }).then(function (r) {
                    if (r && r.ok) {
                      props.toast('已清理过期队列');
                      loadPending();
                    }
                  });
                }
              },
              '清理过期'
            )
          )
        },
        h(
          Row,
          { label: '最新一条主动搭话' },
          h('span', null, String(first.prompt || '')),
          h(Tag, { tone: 'accent' }, first.channelId || 'dsh:main')
        )
      );
    }

    function TimelineProactiveDrawer(props) {
      var itemsState = React.useState([]);
      var items = itemsState[0];
      var setItems = itemsState[1];
      var formState = React.useState({ intent: '', channelId: 'dsh:main', delayMin: 15 });
      var form = formState[0];
      var setForm = formState[1];

      function loadTimeline() {
        api('/timeline/intents').then(function (r) {
          if (r && r.ok && Array.isArray(r.items)) setItems(r.items);
        });
      }
      React.useEffect(loadTimeline, []);

      return h(
        Group,
        {
          title: '主动时间线与桌面触达（Track B）',
          desc: '意图 + 时间窗重规划队列与状态信号，避免僵硬固定时刻强行弹窗（默认收起）',
          collapsible: true,
          defaultOpen: false,
          badge: '计划 ' + items.length,
          extra: h(Button, { size: 'sm', onClick: loadTimeline }, '刷新时间线')
        },
        h(
          Row,
          { label: '添加重规划主动意图' },
          h(Input, {
            value: form.intent,
            width: '210px',
            placeholder: '意图：如 问问刚才忙完没',
            onChange: function (v) { setForm(Object.assign({}, form, { intent: v })); }
          }),
          h(Input, {
            value: form.channelId,
            mono: true,
            width: '130px',
            placeholder: 'dsh:main',
            onChange: function (v) { setForm(Object.assign({}, form, { channelId: v })); }
          }),
          h(
            Button,
            {
              size: 'sm',
              tone: 'primary',
              onClick: function () {
                if (!form.intent.trim()) return props.toast('请填写主动意图内容', 'err');
                api('/timeline/intents', {
                  method: 'POST',
                  body: {
                    ownerId: 'user:master',
                    intent: form.intent.trim(),
                    channelId: form.channelId.trim() || 'dsh:main',
                    nextAt: Date.now() + Math.max(1, Number(form.delayMin) || 15) * 60000
                  }
                }).then(function (r) {
                  if (r && r.ok) {
                    setForm(Object.assign({}, form, { intent: '' }));
                    props.toast('已登记可重规划主动时间线');
                    loadTimeline();
                  } else {
                    props.toast((r && r.error) || '创建失败', 'err');
                  }
                });
              }
            },
            '加入时间线'
          )
        ),
        h(
          Row,
          { label: '同步即时信号 (Signal)' },
          h(
            Button,
            {
              size: 'sm',
              onClick: function () {
                api('/timeline/signal', { method: 'POST', body: { ownerId: 'user:master', channelId: form.channelId || 'dsh:main', busyUntil: Date.now() + 30 * 60000, mood: 'neutral' } }).then(function (r) {
                  if (r && r.ok) props.toast('已标记忙碌 30 分钟（时间线将自动顺延）');
                });
              }
            },
            '标记忙碌 30m'
          ),
          h(
            Button,
            {
              size: 'sm',
              onClick: function () {
                api('/timeline/signal', { method: 'POST', body: { ownerId: 'user:master', channelId: form.channelId || 'dsh:main', busyUntil: 0, mood: 'neutral' } }).then(function (r) {
                  if (r && r.ok) props.toast('已恢复空闲松弛信号');
                });
              }
            },
            '恢复空闲状态'
          )
        ),
        items.length > 0 &&
          h(
            'div',
            { className: 'fc-list' },
            items.slice(0, 6).map(function (it) {
              return h(
                'div',
                { key: it.id, className: 'fc-item' },
                h(
                  'div',
                  { className: 'fc-item-head' },
                  h('span', null, h(Tag, { tone: 'accent' }, it.decision || it.status || 'scheduled'), ' ', h('strong', null, it.intent || it.prompt || '')),
                  h(
                    Button,
                    {
                      size: 'sm',
                      onClick: function () {
                        api('/timeline/intents/' + encodeURIComponent(it.id), { method: 'DELETE' }).then(function (r) {
                          if (r && r.ok) loadTimeline();
                        });
                      }
                    },
                    '撤销'
                  )
                )
              );
            })
          )
      );
    }

    function CoWatchDrawer(props) {
      var cwState = React.useState(null);
      var cw = cwState[0];
      var setCw = cwState[1];
      var vidState = React.useState('');
      var videoIn = vidState[0];
      var setVideoIn = vidState[1];
      var lrcState = React.useState({ title: '', artist: '', lyrics: '' });
      var lrcForm = lrcState[0];
      var setLrcForm = lrcState[1];
      var beatState = React.useState('');
      var beatIn = beatState[0];
      var setBeatIn = beatState[1];

      function loadCw() {
        api('/presence/cowatch').then(function (r) {
          if (r && r.ok) setCw(r);
        });
      }
      React.useEffect(loadCw, []);

      var active = cw && cw.active;
      return h(
        Group,
        {
          title: '显式共赏：B站视频与歌词锚点',
          desc: '纯用户主动投喂 B 站 BV/链接或 LRC 歌词一起吐槽留档，绝不自动窥屏（默认收起）',
          collapsible: true,
          defaultOpen: false,
          badge: active ? ('正在' + (active.kind === 'lyrics' ? '听歌' : '看视频')) : '空闲',
          extra: h(Button, { size: 'sm', onClick: loadCw }, '刷新共赏')
        },
        h(
          Row,
          { label: '开启 B 站视频共赏' },
          h(Input, { value: videoIn, width: '240px', placeholder: '输入 BV 号、B 站链接或标题…', onChange: setVideoIn }),
          h(
            Button,
            {
              size: 'sm',
              tone: 'primary',
              onClick: function () {
                if (!videoIn.trim()) return props.toast('请输入 BV 号或标题', 'err');
                api('/presence/cowatch/video', { method: 'POST', body: { input: videoIn.trim() } }).then(function (r) {
                  if (r && r.ok) {
                    setVideoIn('');
                    props.toast('已开启视频共赏：' + r.session.title);
                    loadCw();
                  } else {
                    props.toast((r && r.error) || '开启失败', 'err');
                  }
                });
              }
            },
            '开始一起看'
          )
        ),
        h(
          Row,
          { stack: true, label: '开启歌词共赏 (LRC / 文本)' },
          h(
            'div',
            { className: 'fc-row-ctrl' },
            h(Input, { value: lrcForm.title, width: '160px', placeholder: '歌名', onChange: function (v) { setLrcForm(Object.assign({}, lrcForm, { title: v })); } }),
            h(Input, { value: lrcForm.artist, width: '130px', placeholder: '歌手', onChange: function (v) { setLrcForm(Object.assign({}, lrcForm, { artist: v })); } }),
            h(
              Button,
              {
                size: 'sm',
                onClick: function () {
                  if (!lrcForm.title.trim()) return props.toast('请填写歌名', 'err');
                  api('/presence/cowatch/lyrics', { method: 'POST', body: lrcForm }).then(function (r) {
                    if (r && r.ok) {
                      setLrcForm({ title: '', artist: '', lyrics: '' });
                      props.toast('已开启共听歌词：' + r.session.title);
                      loadCw();
                    } else {
                      props.toast((r && r.error) || '开启失败', 'err');
                    }
                  });
                }
              },
              '开始共听歌词'
            )
          ),
          h('textarea', {
            className: 'fc-area',
            rows: 2,
            value: lrcForm.lyrics,
            placeholder: '可选粘贴几行 [mm:ss] LRC 歌词或段落…',
            onChange: function (e) { setLrcForm(Object.assign({}, lrcForm, { lyrics: e.target.value })); }
          })
        ),
        active &&
          h(
            Row,
            { stack: true, label: '当前进行中：' + active.title },
            h(
              'div',
              { className: 'fc-row-ctrl' },
              h(Input, { value: beatIn, width: '220px', placeholder: '记一句吐槽或高能瞬间…', onChange: setBeatIn }),
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () {
                    if (!beatIn.trim()) return props.toast('请填写随手记', 'err');
                    api('/presence/cowatch/beat', { method: 'POST', body: { note: beatIn.trim() } }).then(function (r) {
                      if (r && r.ok) {
                        setBeatIn('');
                        props.toast('已记录共赏瞬记');
                        loadCw();
                      }
                    });
                  }
                },
                '记一笔吐槽'
              ),
              h(
                Button,
                {
                  size: 'sm',
                  tone: 'primary',
                  onClick: function () {
                    api('/presence/cowatch/end', { method: 'POST', body: { saveArtifact: true } }).then(function (r) {
                      if (r && r.ok) {
                        props.toast('已结束共赏并归档入共享手账');
                        loadCw();
                      }
                    });
                  }
                },
                '结束并归档'
              )
            )
          )
      );
    }

    function SharedSpaceDrawer(props) {
      var stState = React.useState({ insideJokes: [], artifacts: [], activeCoplay: null });
      var data = stState[0];
      var setData = stState[1];
      var jokeFormState = React.useState({ phrase: '', meaning: '' });
      var jokeForm = jokeFormState[0];
      var setJokeForm = jokeFormState[1];
      var artTitleState = React.useState('');
      var artTitle = artTitleState[0];
      var setArtTitle = artTitleState[1];
      var ritualState = React.useState(null);
      var ritualOut = ritualState[0];
      var setRitualOut = ritualState[1];

      function loadShared() {
        api('/shared/overview').then(function (r) {
          if (r && r.ok) {
            setData({
              insideJokes: r.insideJokes || [],
              artifacts: r.artifacts || [],
              activeCoplay: r.activeCoplay || null
            });
          }
        });
      }
      React.useEffect(loadShared, []);

      function startPlay(gameType) {
        api('/shared/coplay/start', { method: 'POST', body: { gameType: gameType } }).then(function (r) {
          if (r && r.ok) {
            props.toast('已开启轻共玩：' + (r.title || gameType));
            loadShared();
          } else {
            props.toast((r && r.error) || '开启失败', 'err');
          }
        });
      }

      return h(
        Group,
        {
          title: '共享手账、专属内部梗与轻共玩',
          desc: '两人专属暗号词典、共听/里程碑手账时间线与零门槛共玩（默认收起）',
          collapsible: true,
          defaultOpen: false,
          badge: '暗号 ' + data.insideJokes.length + ' · 物件 ' + data.artifacts.length,
          extra: h(Button, { size: 'sm', onClick: loadShared }, '刷新空间')
        },
        h(
          Row,
          { label: '零门槛轻共玩' },
          data.activeCoplay
            ? h(Tag, { tone: 'ok' }, '进行中：' + data.activeCoplay.game_type)
            : h(Tag, null, '当前空闲'),
          h(Button, { size: 'sm', onClick: function () { startPlay('turtle_soup'); } }, '深夜海龟汤'),
          h(Button, { size: 'sm', onClick: function () { startPlay('story_relay'); } }, '故事接龙'),
          h(Button, { size: 'sm', onClick: function () { startPlay('pick_helper'); } }, '选择拍板'),
          data.activeCoplay &&
            h(
              Button,
              {
                size: 'sm',
                tone: 'primary',
                onClick: function () {
                  api('/shared/coplay/end', { method: 'POST', body: { saveArtifact: true } }).then(function (r) {
                    if (r && r.ok) {
                      props.toast('已收局并记入共享手账');
                      loadShared();
                    }
                  });
                }
              },
              '收局记入账本'
            )
        ),
        h(
          Row,
          { label: '今日仪式、海龟汤题库与明信片' },
          h(
            Button,
            {
              size: 'sm',
              onClick: function () {
                api('/shared/rituals/fortune', { method: 'POST', body: { saveToArtifacts: true } }).then(function (r) {
                  if (r && r.ok && r.fortune) {
                    setRitualOut({ kind: 'fortune', fortune: r.fortune });
                    props.toast('已抽取今日鲸鱼签');
                    loadShared();
                  }
                });
              }
            },
            '今日鲸鱼签'
          ),
          h(
            Button,
            {
              size: 'sm',
              onClick: function () {
                api('/shared/rituals/deep-talk', { method: 'POST', body: {} }).then(function (r) {
                  if (r && r.ok && r.card) {
                    setRitualOut({ kind: 'deep_talk', stage: r.stage, card: r.card });
                    props.toast('已抽出一张问答卡');
                  }
                });
              }
            },
            '抽一张问答卡'
          ),
          h(
            Button,
            {
              size: 'sm',
              onClick: function () {
                api('/shared/rituals/turtle-soup/draw', { method: 'POST', body: {} }).then(function (r) {
                  if (r && r.ok && r.puzzle) {
                    setRitualOut({ kind: 'turtle_soup', puzzle: r.puzzle, hints: [] });
                    props.toast('已抽取海龟汤题库');
                    loadShared();
                  }
                });
              }
            },
            '海龟汤题库'
          ),
          (data.activeCoplay || (ritualOut && ritualOut.kind === 'turtle_soup')) &&
            h(
              Button,
              {
                size: 'sm',
                onClick: function () {
                  api('/shared/rituals/turtle-soup/hint', { method: 'POST', body: {} }).then(function (r) {
                    if (r && r.ok) {
                      setRitualOut({ kind: 'hint', hintIndex: r.hintIndex, totalHints: r.totalHints, hint: r.hint });
                      props.toast('已显示第 ' + r.hintIndex + ' 条提示');
                    } else {
                      props.toast((r && r.error) || '暂无可用提示', 'err');
                    }
                  });
                }
              },
              '给一条提示'
            ),
          (data.activeCoplay || (ritualOut && ritualOut.kind === 'hint')) &&
            h(
              Button,
              {
                size: 'sm',
                onClick: function () {
                  api('/shared/rituals/turtle-soup/hint', { method: 'POST', body: { revealTruth: true } }).then(function (r) {
                    if (r && r.ok) {
                      setRitualOut({ kind: 'truth', title: r.title, truth: r.truth });
                      props.toast('已揭晓海龟汤汤底');
                    } else {
                      props.toast((r && r.error) || '揭晓失败', 'err');
                    }
                  });
                }
              },
              '揭晓汤底'
            ),
          h(
            Button,
            {
              size: 'sm',
              onClick: function () {
                api('/shared/chronicle?days=7').then(function (r) {
                  if (r && r.ok && r.chronicle) {
                    setRitualOut({ kind: 'chronicle', chronicle: r.chronicle });
                    props.toast('已生成近 7 天关系编年简览');
                  }
                });
              }
            },
            '预览关系明信片'
          ),
          h('a', { className: 'fc-btn', href: '/api/plugins/fish-core/shared/chronicle/card?format=html', target: '_blank', rel: 'noreferrer' }, '打开明信片页')
        ),
        ritualOut &&
          h(
            Row,
            { stack: true, label: '当前抽取 / 编年预览' },
            h('pre', { className: 'fc-code' }, JSON.stringify(ritualOut, null, 2))
          ),
        h(
          Row,
          { label: '专属内部梗 (' + data.insideJokes.length + ' 条)' },
          h(Input, {
            value: jokeForm.phrase,
            width: '150px',
            placeholder: '暗号词条',
            onChange: function (v) { setJokeForm(Object.assign({}, jokeForm, { phrase: v })); }
          }),
          h(Input, {
            value: jokeForm.meaning,
            width: '210px',
            placeholder: '两人约定的含义/出处',
            onChange: function (v) { setJokeForm(Object.assign({}, jokeForm, { meaning: v })); }
          }),
          h(
            Button,
            {
              size: 'sm',
              tone: 'primary',
              onClick: function () {
                if (!jokeForm.phrase.trim()) return props.toast('请填写暗号词条', 'err');
                api('/shared/inside-jokes', { method: 'POST', body: jokeForm }).then(function (r) {
                  if (r && r.ok) {
                    setJokeForm({ phrase: '', meaning: '' });
                    props.toast('已收录专属暗号');
                    loadShared();
                  } else {
                    props.toast((r && r.error) || '收录失败', 'err');
                  }
                });
              }
            },
            '收录暗号'
          )
        ),
        data.insideJokes.length > 0 &&
          h(
            'div',
            { className: 'fc-list' },
            data.insideJokes.slice(0, 6).map(function (jk) {
              return h(
                'div',
                { key: jk.id, className: 'fc-item' },
                h(
                  'div',
                  { className: 'fc-item-head' },
                  h('span', null, h('strong', null, '「' + jk.phrase + '」'), ' · ', jk.meaning || jk.origin_context || '默契暗号'),
                  h(
                    'div',
                    { className: 'fc-row-ctrl' },
                    h(Tag, null, '用过 ' + (jk.use_count || 0) + ' 次'),
                    h(
                      Button,
                      {
                        size: 'sm',
                        onClick: function () {
                          api('/shared/inside-jokes/' + encodeURIComponent(jk.id), { method: 'DELETE' }).then(function (r) {
                            if (r && r.ok) loadShared();
                          });
                        }
                      },
                      '删'
                    )
                  )
                )
              );
            })
          ),
        h(
          Row,
          { label: '共享手账时间线 (' + data.artifacts.length + ' 件)' },
          h(Input, {
            value: artTitle,
            width: '240px',
            placeholder: '记一条共同物件/歌单/里程碑…',
            onChange: setArtTitle
          }),
          h(
            Button,
            {
              size: 'sm',
              onClick: function () {
                if (!artTitle.trim()) return props.toast('请填写手账标题', 'err');
                api('/shared/artifacts', { method: 'POST', body: { kind: 'moment', title: artTitle.trim() } }).then(function (r) {
                  if (r && r.ok) {
                    setArtTitle('');
                    props.toast('已记入共享手账');
                    loadShared();
                  } else {
                    props.toast((r && r.error) || '写入失败', 'err');
                  }
                });
              }
            },
            '记一笔'
          )
        ),
        data.artifacts.length > 0 &&
          h(
            'div',
            { className: 'fc-list' },
            data.artifacts.slice(0, 6).map(function (art) {
              return h(
                'div',
                { key: art.id, className: 'fc-item' },
                h(
                  'div',
                  { className: 'fc-item-head' },
                  h(
                    'span',
                    null,
                    h(Tag, { tone: art.pinned ? 'accent' : 'default' }, art.kind || 'moment'),
                    ' ',
                    h('strong', null, art.title),
                    art.detail ? (' · ' + art.detail) : ''
                  ),
                  h(
                    'div',
                    { className: 'fc-row-ctrl' },
                    h(
                      Button,
                      {
                        size: 'sm',
                        onClick: function () {
                          api('/shared/artifacts/' + encodeURIComponent(art.id) + '/pin', { method: 'POST', body: {} }).then(function (r) {
                            if (r && r.ok) loadShared();
                          });
                        }
                      },
                      art.pinned ? '取消置顶' : '置顶'
                    ),
                    h(
                      Button,
                      {
                        size: 'sm',
                        onClick: function () {
                          api('/shared/artifacts/' + encodeURIComponent(art.id), { method: 'DELETE' }).then(function (r) {
                            if (r && r.ok) loadShared();
                          });
                        }
                      },
                      '删'
                    )
                  )
                )
              );
            })
          )
      );
    }

    function XrayTab(props) {
      var st = React.useState(null);
      var xray = st[0];
      var setXray = st[1];
      var rcState = React.useState([]);
      var receipts = rcState[0];
      var setReceipts = rcState[1];

      function load() {
        api('/xray').then(function (r) {
          if (r && r.ok) setXray(r.xray || null);
        });
        api('/receipts?limit=12').then(function (r) {
          if (r && r.ok) setReceipts(r.items || r.receipts || []);
        });
      }
      React.useEffect(load, []);

      var modelName = (xray && xray.route && xray.route.model) || 'runtime';
      var recalledPreview = (xray && xray.recalledPreview) || [];
      return h(
        React.Fragment,
        null,
        h(
          Group,
          {
            title: '最近一轮 Prompt X-Ray 透视',
            desc: '查看最近一次对话中注入的工作记忆、检索原子、世界书与梗百科切片',
            extra: h(Button, { size: 'sm', onClick: load }, '刷新 X-Ray')
          },
          !xray
            ? h('div', { className: 'fc-empty' }, '尚无本会话对话 X-Ray 记录，请先发起一次对话（桌面端重启后将在下次发言后生成）。')
            : h(
                React.Fragment,
                null,
                h(
                  Row,
                  { label: '本轮路由与检索摘要' },
                  h(Tag, { tone: 'accent' }, modelName),
                  h(Tag, null, '渠道 ' + (xray.channel || 'dsh')),
                  h(Tag, null, '场景 ' + ((xray.sceneFrame && xray.sceneFrame.scene) || '—')),
                  h(Tag, { tone: xray.vecStatus === 'ok' ? 'ok' : 'warn' }, '向量 ' + (xray.vecStatus || '—')),
                  h(Tag, null, '召回 ' + recalledPreview.length + ' 条 / 滤低分 ' + (xray.droppedLowScoreCount || 0) + ' 条')
                ),
                recalledPreview.length > 0 &&
                  h(
                    Row,
                    { stack: true, label: '本轮实际注入记忆 (' + recalledPreview.length + ')' },
                    h(
                      'div',
                      { className: 'fc-list' },
                      recalledPreview.map(function (it) {
                        return h(
                          'div',
                          { key: it.id, className: 'fc-item' },
                          h(
                            'div',
                            { className: 'fc-item-head' },
                            h(Tag, { tone: 'accent' }, MEM_KIND_LABELS[it.kind] || it.kind),
                            h('span', { className: 'fc-row-help fc-mono' }, 'score=' + Number(it.score || 0).toFixed(3))
                          ),
                          h('div', null, it.content)
                        );
                      })
                    )
                  ),
                h(
                  'div',
                  { className: 'fc-row fc-row-stack' },
                  h(
                    StepCapsule,
                    { title: '动态上下文注入文本 (dynamicContext)', badge: String((xray.dynamicContext || '').length) + ' 字', defaultOpen: false },
                    h('pre', { className: 'fc-code' }, xray.dynamicContext || '')
                  ),
                  h(
                    StepCapsule,
                    { title: '完整 X-Ray 结构树', badge: modelName, defaultOpen: false },
                    h('pre', { className: 'fc-code' }, JSON.stringify(xray, null, 2))
                  )
                )
              )
        ),
        h(
          Group,
          {
            title: '历史回合记忆回执 (Turn Memory Receipts · ' + receipts.length + ')',
            desc: '重启后仍保留每次对话实际读取/强化的记忆可观测流水',
            collapsible: true,
            defaultOpen: false,
            badge: receipts.length + ' 条回执'
          },
          receipts.length === 0
            ? h('div', { className: 'fc-empty' }, '暂无历史回合回执记录')
            : h(
                'div',
                { className: 'fc-list' },
                receipts.map(function (rc) {
                  var reads = Array.isArray(rc.reads) ? rc.reads : [];
                  var writes = Array.isArray(rc.writes) ? rc.writes : [];
                  return h(
                    'div',
                    { key: rc.turn_id, className: 'fc-item' },
                    h(
                      'div',
                      { className: 'fc-item-head' },
                      h('strong', { className: 'fc-mono' }, rc.turn_id),
                      h(
                        'div',
                        { className: 'fc-row-ctrl' },
                        h(Tag, null, rc.owner_id),
                        h(Tag, { tone: 'accent' }, '读 ' + reads.length),
                        h(Tag, { tone: writes.length ? 'ok' : 'default' }, '强化写 ' + writes.length),
                        h('span', { className: 'fc-row-help' }, fmtTime(rc.created_at))
                      )
                    ),
                    reads.length > 0 &&
                      h(
                        'div',
                        { className: 'fc-row-help' },
                        reads.slice(0, 4).map(function (r) { return r.preview; }).join(' · ')
                      )
                  );
                })
              )
        )
      );
    }

    var MEM_KIND_LABELS = {
      fact: '事实',
      preference: '偏好',
      event: '事件',
      promise: '承诺',
      boundary: '边界',
      correction: '纠错',
      episode: '片段'
    };

    var STAGE_LABELS = {
      guarded: '戒备疏离',
      strained: '别扭冷战',
      stranger: '初识路人',
      nodding: '群里眼熟',
      acquaintance: '普通熟人',
      buddy: '搭子损友',
      friend: '真心朋友',
      confidant: '知己密友',
      close: '亲密羁绊',
      romantic: '暧昧心动'
    };

    var ROLE_LABELS = {
      unspecified: '未指定角色',
      master: '专属主人 / 核心伴侣',
      partner: '恋人 / 对象',
      bestie: '死党 / 闺蜜',
      family: '家人 / 亲属',
      mentor: '前辈 / 师长',
      peer: '同学 / 同事',
      gaming_buddy: '游戏 / 追番搭子',
      group_regular: '群聊常客',
      banter_rival: '欢喜冤家 / 嘴炮对手',
      helper: '技术 / 同好大佬',
      other_ai: '观察中 / 其他 AI'
    };

    var ATTACHMENT_LABELS = {
      secure: '安全平稳',
      warm_cling: '偏暖惦记',
      independent: '独立松弛',
      tsundere: '嘴硬心软'
    };

    var PERSON_EDGE_LABELS = {
      knows: '认识',
      group_mate: '同群熟人',
      likes: '欣赏 / 合拍',
      dislikes: '不对付',
      rival: '互怼竞争',
      family: '亲属'
    };

    var EDGE_LABELS = {
      causal: '因果',
      temporal: '时序',
      semantic: '语义',
      entity: '实体'
    };

    var MEMORY_TIERS = [
      { tier: 1, code: 'L1', label: '轻印象', shortLabel: '轻印象', canonical: 0.22, desc: '一次性闲聊碎片、随口一提（<0.35）' },
      { tier: 2, code: 'L2', label: '日常动态', shortLabel: '日常', canonical: 0.44, desc: '普通群聊事件与生活动态（0.35~0.54）' },
      { tier: 3, code: 'L3', label: '稳定事实', shortLabel: '稳定', canonical: 0.64, desc: '长期稳定的个人事实、习惯与偏好（0.55~0.74）' },
      { tier: 4, code: 'L4', label: '重要节点', shortLabel: '重要', canonical: 0.80, desc: '重要约定/承诺与关键关系事件（0.75~0.87）' },
      { tier: 5, code: 'L5', label: '核心边界', shortLabel: '核心', canonical: 0.94, desc: '显式纠错、底线/称呼边界与核心身份（>=0.88）' }
    ];

    function getMemoryTier(imp) {
      var n = Number(imp);
      var val = isFinite(n) && n > 0 ? n : 0.44;
      if (val < 0.35) return MEMORY_TIERS[0];
      if (val < 0.55) return MEMORY_TIERS[1];
      if (val < 0.75) return MEMORY_TIERS[2];
      if (val < 0.88) return MEMORY_TIERS[3];
      return MEMORY_TIERS[4];
    }

    function tierCanonical(tierNum) {
      var t = Math.max(1, Math.min(5, Math.round(Number(tierNum) || 3)));
      return MEMORY_TIERS[t - 1].canonical;
    }

    function defaultTierForKind(kind, scope) {
      var k = String(kind || 'fact');
      var s = String(scope || 'private');
      if (k === 'correction') return 5;
      if (k === 'boundary') return s === 'private' ? 5 : 4;
      if (k === 'promise') return 4;
      if (k === 'preference') return 3;
      if (k === 'fact') return s === 'group' ? 2 : 3;
      if (k === 'event') return s === 'group' ? 2 : 3;
      if (k === 'episode') return s === 'group' ? 1 : 2;
      return 2;
    }

    function MemoryInspectorTab(props) {
      var pState = React.useState([]);
      var persons = pState[0];
      var setPersons = pState[1];
      var privPState = React.useState([]);
      var privatePersons = privPState[0];
      var setPrivatePersons = privPState[1];
      var grpState = React.useState([]);
      var groups = grpState[0];
      var setGroups = grpState[1];
      var showAllPState = React.useState(false);
      var showAllPersons = showAllPState[0];
      var setShowAllPersons = showAllPState[1];

      var fState = React.useState({
        ownerId: 'all',
        scope: 'all',
        groupId: '',
        kind: '',
        tier: '',
        sort: 'recent',
        status: 'active',
        q: '',
        from: '',
        to: '',
        page: 0
      });
      var filter = fState[0];
      var setFilter = fState[1];

      var dState = React.useState({ items: [], total: 0, currentGenerationId: 0, tierCounts: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }, unfilteredTotal: 0 });
      var data = dState[0];
      var setData = dState[1];

      var bulkState = React.useState(false);
      var bulkMode = bulkState[0];
      var setBulkMode = bulkState[1];
      var selState = React.useState({});
      var selectedMap = selState[0];
      var setSelectedMap = selState[1];
      var bulkScopeState = React.useState('private');
      var bulkScope = bulkScopeState[0];
      var setBulkScope = bulkScopeState[1];
      var bulkTierState = React.useState('3');
      var bulkTier = bulkTierState[0];
      var setBulkTier = bulkTierState[1];

      var editState = React.useState(null);
      var editing = editState[0];
      var setEditing = editState[1];

      var addState = React.useState({ content: '', kind: 'fact', tier: '3', customTier: false });
      var addDraft = addState[0];
      var setAddDraft = addState[1];
      var gStatsState = React.useState(null);
      var gStats = gStatsState[0];
      var setGStats = gStatsState[1];
      var nbState = React.useState({ id: '', items: [] });
      var openNb = nbState[0];
      var setOpenNb = nbState[1];

      function loadPersons() {
        api('/inspector/persons').then(function (r) {
          if (r && r.ok) {
            setPersons(r.persons || []);
            setPrivatePersons(r.privatePersons || r.persons || []);
            setGroups(r.groups || []);
          }
        });
        api('/graph/stats').then(function (r) {
          if (r && r.ok) setGStats(r);
        });
      }

      function loadMemories() {
        var limit = 60;
        var qs =
          'ownerId=' +
          encodeURIComponent(filter.ownerId) +
          '&scope=' +
          encodeURIComponent(filter.scope) +
          '&groupId=' +
          encodeURIComponent(filter.groupId || '') +
          '&kind=' +
          encodeURIComponent(filter.kind) +
          '&tier=' +
          encodeURIComponent(filter.tier || '') +
          '&sort=' +
          encodeURIComponent(filter.sort || 'recent') +
          '&status=' +
          encodeURIComponent(filter.status) +
          '&q=' +
          encodeURIComponent(filter.q) +
          '&from=' +
          encodeURIComponent(filter.from) +
          '&to=' +
          encodeURIComponent(filter.to) +
          '&limit=' +
          limit +
          '&offset=' +
          String(filter.page * limit);
        api('/inspector/memories?' + qs).then(function (r) {
          if (r && r.ok) setData(r);
        });
      }

      React.useEffect(loadPersons, []);
      React.useEffect(loadMemories, [
        filter.ownerId,
        filter.scope,
        filter.groupId,
        filter.kind,
        filter.tier,
        filter.sort,
        filter.status,
        filter.q,
        filter.from,
        filter.to,
        filter.page
      ]);

      function updateFilter(patch) {
        setSelectedMap({});
        setFilter(Object.assign({}, filter, patch, { page: patch.page !== undefined ? patch.page : 0 }));
      }

      var items = data.items || [];
      var tierCounts = data.tierCounts || { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
      var curGen = data.currentGenerationId || 0;
      var shownPersons = showAllPersons ? privatePersons : privatePersons.slice(0, 10);
      var activeGroup = null;
      if (filter.groupId) {
        for (var gi = 0; gi < groups.length; gi += 1) {
          if (groups[gi].groupId === filter.groupId) {
            activeGroup = groups[gi];
            break;
          }
        }
      }
      var selectedIds = Object.keys(selectedMap).filter(function (k) {
        return selectedMap[k];
      });
      var hasNarrowFilter =
        filter.ownerId !== 'all' ||
        filter.scope !== 'all' ||
        filter.groupId !== '' ||
        filter.kind !== '' ||
        filter.tier !== '' ||
        filter.q.trim() !== '' ||
        filter.from !== '' ||
        filter.to !== '';

      function runBulk(action, value, label, byFilter) {
        var target = byFilter
          ? { filter: filter }
          : { ids: selectedIds };
        api('/inspector/bulk', Object.assign({ method: 'POST', body: Object.assign({}, target, { action: action, value: value, dryRun: true }) })).then(function (dry) {
          if (!dry || !dry.ok) {
            props.toast((dry && dry.error) || '预检失败', 'err');
            return;
          }
          if (!dry.matched) {
            props.toast('没有符合条件的记忆', 'warn');
            return;
          }
          api('/inspector/bulk', { method: 'POST', body: Object.assign({}, target, { action: action, value: value }) }).then(function (r) {
            if (r && r.ok) {
              setSelectedMap({});
              props.toast(label + '：共处理 ' + r.changed + ' 条（预检命中 ' + dry.matched + ' 条）');
              loadMemories();
              loadPersons();
            } else {
              props.toast((r && r.error) || '批量执行失败', 'err');
            }
          });
        });
      }

      function vecBadgeOf(m) {
        if (m.status !== 'active') return { tone: 'mute', text: m.status === 'superseded' ? '已替换归档' : '已删除' };
        if (m.vecGenerationId == null) return { tone: 'warn', text: '待向量化' };
        if (curGen > 0 && Number(m.vecGenerationId) === Number(curGen)) return { tone: 'ok', text: '已向量化' };
        return { tone: 'warn', text: '向量过期' };
      }

      return h(
        React.Fragment,
        null,
        h(
          Group,
          {
            title: '记忆检视与筛选（' + (data.total || 0) + ' 条）',
            desc: gStats
              ? '四图边：总 ' +
                (gStats.total || 0) +
                '（语义 ' +
                (gStats.semantic || 0) +
                ' / 因果 ' +
                (gStats.causal || 0) +
                ' / 时序 ' +
                (gStats.temporal || 0) +
                ' / 实体 ' +
                (gStats.entity || 0) +
                '）· 实时语义去重 ' +
                (gStats.semanticDeduped || 0) +
                ' 次'
              : '对齐 dsh-fish-soul：按人点选、原地纠错留档、向量状态与四图边邻居漫游',
            extra: h(
              'div',
              { className: 'fc-row-ctrl' },
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () {
                    api('/graph/rebuild', { method: 'POST' }).then(function (r) {
                      if (r && r.ok) {
                        if (r.stats) setGStats(r.stats);
                        props.toast('四图边构建完成：扫描 ' + r.scanned + ' 条，新增语义边 ' + r.semanticLinked);
                      } else {
                        props.toast((r && r.error) || '构建失败', 'err');
                      }
                    });
                  }
                },
                '补全四图边'
              ),
              h(
                Button,
                {
                  size: 'sm',
                  tone: bulkMode ? 'primary' : 'default',
                  onClick: function () {
                    setSelectedMap({});
                    setBulkMode(!bulkMode);
                  }
                },
                bulkMode ? '完成批量' : '批量管理'
              ),
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () {
                    loadPersons();
                    loadMemories();
                  }
                },
                '刷新'
              )
            )
          },
          h(
            Row,
            { stack: true, label: '按私聊人物筛选' },
            h(
              'div',
              { className: 'fc-pills-bar' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'fc-filter-pill',
                  'data-active': filter.ownerId === 'all' && !filter.groupId && filter.scope !== 'group' ? 'true' : 'false',
                  onClick: function () {
                    updateFilter({ ownerId: 'all', groupId: '', scope: 'all' });
                  }
                },
                '全部记忆'
              ),
              shownPersons.map(function (p) {
                var cnt = p.privateCount !== undefined ? p.privateCount : p.activeCount;
                return h(
                  'button',
                  {
                    key: p.ownerId,
                    type: 'button',
                    className: 'fc-filter-pill',
                    'data-active': filter.ownerId === p.ownerId && !filter.groupId ? 'true' : 'false',
                    onClick: function () {
                      updateFilter({
                        ownerId: p.ownerId,
                        groupId: '',
                        scope: 'private'
                      });
                    }
                  },
                  (p.isMaster ? '主人 · ' : '') + p.displayName + ' (' + cnt + ')'
                );
              }),
              privatePersons.length > 10 &&
                h(
                  Button,
                  {
                    size: 'sm',
                    onClick: function () {
                      setShowAllPersons(!showAllPersons);
                    }
                  },
                  showAllPersons ? '收起' : '展开其余 ' + (privatePersons.length - 10) + ' 人'
                )
            )
          ),
          groups.length > 0 &&
            h(
              Row,
              { stack: true, label: '按群聊空间筛选' },
              h(
                'div',
                { className: 'fc-pills-bar' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fc-filter-pill',
                    'data-active': filter.scope === 'group' && !filter.groupId && filter.ownerId === 'all' ? 'true' : 'false',
                    onClick: function () {
                      updateFilter({ ownerId: 'all', scope: 'group', groupId: '' });
                    }
                  },
                  '全部群聊'
                ),
                groups.map(function (g) {
                  return h(
                    'button',
                    {
                      key: g.groupId,
                      type: 'button',
                      className: 'fc-filter-pill',
                      'data-active': filter.groupId === g.groupId ? 'true' : 'false',
                      onClick: function () {
                        updateFilter({ ownerId: 'all', scope: 'group', groupId: g.groupId });
                      }
                    },
                    g.displayName + ' (' + g.activeCount + ')'
                  );
                })
              ),
              activeGroup &&
                h(
                  'div',
                  { className: 'fc-pills-bar', style: { marginTop: '6px' } },
                  h('span', { className: 'fc-row-help', style: { alignSelf: 'center', marginRight: '4px' } }, '群内来源:'),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fc-filter-pill',
                      'data-active': filter.ownerId === 'all' ? 'true' : 'false',
                      onClick: function () {
                        updateFilter({ ownerId: 'all' });
                      }
                    },
                    '全群汇总 (' + activeGroup.activeCount + ')'
                  ),
                  activeGroup.sharedCount > 0 &&
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fc-filter-pill',
                        'data-active': filter.ownerId === activeGroup.ownerId ? 'true' : 'false',
                        onClick: function () {
                          updateFilter({ ownerId: activeGroup.ownerId });
                        }
                      },
                      '群共享 (' + activeGroup.sharedCount + ')'
                    ),
                  (activeGroup.speakers || []).map(function (sp) {
                    return h(
                      'button',
                      {
                        key: sp.ownerId,
                        type: 'button',
                        className: 'fc-filter-pill',
                        'data-active': filter.ownerId === sp.ownerId ? 'true' : 'false',
                        onClick: function () {
                          updateFilter({ ownerId: sp.ownerId });
                        }
                      },
                      (sp.isMaster ? '主人 · ' : '') + sp.displayName + ' (' + sp.count + ')'
                    );
                  })
                )
            ),
          h(
            Row,
            { stack: true, label: '按记忆分级筛选（1★ 轻印象 → 5★ 核心边界）' },
            h(
              'div',
              { className: 'fc-toolbar' },
              h(
                'div',
                { className: 'fc-pills-bar' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'fc-filter-pill',
                    'data-active': !filter.tier ? 'true' : 'false',
                    onClick: function () {
                      updateFilter({ tier: '' });
                    }
                  },
                  '全部 (' + (data.unfilteredTotal !== undefined ? data.unfilteredTotal : (data.total || 0)) + ')'
                ),
                [5, 4, 3, 2, 1].map(function (tNum) {
                  var info = MEMORY_TIERS[tNum - 1];
                  var cnt = tierCounts[tNum] || 0;
                  return h(
                    'button',
                    {
                      key: 'tier-' + tNum,
                      type: 'button',
                      className: 'fc-filter-pill',
                      title: info.desc,
                      'data-active': String(filter.tier) === String(tNum) ? 'true' : 'false',
                      onClick: function () {
                        updateFilter({ tier: String(filter.tier) === String(tNum) ? '' : String(tNum) });
                      }
                    },
                    tNum + '★ ' + info.shortLabel + ' (' + cnt + ')'
                  );
                })
              ),
              h(
                'div',
                { className: 'fc-row-ctrl' },
                h(Select, {
                  value: filter.sort || 'recent',
                  width: '132px',
                  options: [
                    { value: 'recent', label: '按最近更新' },
                    { value: 'importance_desc', label: '分级从高到低' },
                    { value: 'importance_asc', label: '分级从低到高' }
                  ],
                  onChange: function (v) {
                    updateFilter({ sort: v });
                  }
                }),
                h(ConfirmButton, {
                  label: '重评存量分级',
                  confirmLabel: '确认校准现有分级',
                  onConfirm: function () {
                    api('/inspector/rebalance-tiers', { method: 'POST', body: {} }).then(function (r) {
                      if (r && r.ok) {
                        var af = r.after || {};
                        props.toast(
                          '存量分级重评完成：调整 ' +
                            r.changed +
                            '/' +
                            r.total +
                            ' 条（5★:' +
                            (af[5] || 0) +
                            ' / 4★:' +
                            (af[4] || 0) +
                            ' / 3★:' +
                            (af[3] || 0) +
                            ' / 2★:' +
                            (af[2] || 0) +
                            ' / 1★:' +
                            (af[1] || 0) +
                            '）',
                          'ok'
                        );
                        loadMemories();
                      } else {
                        props.toast((r && r.error) || '重评失败', 'err');
                      }
                    });
                  }
                })
              )
            )
          ),
          h(
            Row,
            { stack: true, label: '条件过滤（状态 / 作用域 / 类型 / 关键词 / 日期）' },
            h(
              'div',
              { className: 'fc-row-ctrl', style: { width: '100%' } },
              h(Seg, {
                value: filter.status,
                options: [
                  { value: 'active', label: '当前有效' },
                  { value: 'outdated', label: '已改 / 已删' },
                  { value: 'all', label: '全部状态' }
                ],
                onChange: function (v) {
                  updateFilter({ status: v });
                }
              }),
              h(Select, {
                value: filter.scope,
                width: '120px',
                options: [
                  { value: 'all', label: '所有作用域' },
                  { value: 'private', label: '私聊 private' },
                  { value: 'group', label: '群聊 group' },
                  { value: 'shared', label: '共享 shared' }
                ],
                onChange: function (v) {
                  updateFilter(v === 'group' ? { scope: v } : { scope: v, groupId: '' });
                }
              }),
              h(Select, {
                value: filter.kind,
                width: '115px',
                options: [{ value: '', label: '全部类型' }].concat(
                  Object.keys(MEM_KIND_LABELS).map(function (k) {
                    return { value: k, label: MEM_KIND_LABELS[k] };
                  })
                ),
                onChange: function (v) {
                  updateFilter({ kind: v });
                }
              }),
              h(Input, {
                value: filter.q,
                width: '210px',
                placeholder: '搜内容或关键词…',
                onChange: function (v) {
                  updateFilter({ q: v });
                }
              }),
              h(Input, {
                type: 'date',
                value: filter.from,
                width: '140px',
                onChange: function (v) {
                  updateFilter({ from: v });
                }
              }),
              h(Input, {
                type: 'date',
                value: filter.to,
                width: '140px',
                onChange: function (v) {
                  updateFilter({ to: v });
                }
              })
            )
          ),
          bulkMode &&
            h(
              'div',
              { className: 'fc-row' },
              h(
                'div',
                { className: 'fc-bulk-bar', style: { width: '100%' } },
                h(
                  Button,
                  {
                    size: 'sm',
                    onClick: function () {
                      if (selectedIds.length === items.length && items.length > 0) {
                        setSelectedMap({});
                      } else {
                        var next = {};
                        items.forEach(function (it) {
                          next[it.id] = true;
                        });
                        setSelectedMap(next);
                      }
                    }
                  },
                  selectedIds.length === items.length && items.length > 0 ? '全不选' : '全选本页 ' + items.length + ' 条'
                ),
                h(Tag, { tone: 'accent' }, '已选 ' + selectedIds.length + ' 条'),
                h(ConfirmButton, {
                  label: '批量软删',
                  disabled: selectedIds.length === 0,
                  onConfirm: function () {
                    runBulk('forget', null, '批量删除', false);
                  }
                }),
                h(
                  Button,
                  {
                    size: 'sm',
                    disabled: selectedIds.length === 0,
                    onClick: function () {
                      runBulk('restore', null, '批量恢复', false);
                    }
                  },
                  '批量恢复'
                ),
                h(Select, {
                  value: bulkTier,
                  width: '128px',
                  options: MEMORY_TIERS.slice()
                    .reverse()
                    .map(function (t) {
                      return { value: String(t.tier), label: t.tier + '★ ' + t.label };
                    }),
                  onChange: setBulkTier
                }),
                h(
                  Button,
                  {
                    size: 'sm',
                    disabled: selectedIds.length === 0,
                    onClick: function () {
                      runBulk('tier', Number(bulkTier), '设为 ' + bulkTier + '★ 分级', false);
                    }
                  },
                  '应用分级'
                ),
                h(Select, {
                  value: bulkScope,
                  width: '110px',
                  options: [
                    { value: 'private', label: '→ private' },
                    { value: 'group', label: '→ group' },
                    { value: 'shared', label: '→ shared' }
                  ],
                  onChange: setBulkScope
                }),
                h(
                  Button,
                  {
                    size: 'sm',
                    disabled: selectedIds.length === 0,
                    onClick: function () {
                      runBulk('scope', bulkScope, '迁移作用域', false);
                    }
                  },
                  '应用作用域'
                ),
                hasNarrowFilter &&
                  h(ConfirmButton, {
                    label: '删除当前筛选全部',
                    confirmLabel: '确认按筛选批量删除',
                    disabled: filter.status !== 'active',
                    onConfirm: function () {
                      runBulk('forget', null, '按筛选删除', true);
                    }
                  })
              )
            ),
          h(
            Row,
            { stack: true, label: '手动补充一条记忆' },
            h(
              'div',
              { className: 'fc-row-ctrl', style: { width: '100%' } },
              h(Select, {
                value: addDraft.kind,
                width: '110px',
                options: Object.keys(MEM_KIND_LABELS).map(function (k) {
                  return { value: k, label: MEM_KIND_LABELS[k] };
                }),
                onChange: function (v) {
                  var inferredScope = filter.scope === 'all' ? (filter.groupId ? 'group' : 'private') : filter.scope;
                  setAddDraft(
                    Object.assign({}, addDraft, {
                      kind: v,
                      tier: addDraft.customTier ? addDraft.tier : String(defaultTierForKind(v, inferredScope))
                    })
                  );
                }
              }),
              h(Select, {
                value: addDraft.tier || '3',
                width: '128px',
                options: MEMORY_TIERS.slice()
                  .reverse()
                  .map(function (t) {
                    return { value: String(t.tier), label: t.tier + '★ ' + t.label };
                  }),
                onChange: function (v) {
                  setAddDraft(Object.assign({}, addDraft, { tier: v, customTier: true }));
                }
              }),
              h(Input, {
                value: addDraft.content,
                width: '320px',
                placeholder: '记一条确切事实、偏好或约定（写入当前选中的人）…',
                onChange: function (v) {
                  setAddDraft(Object.assign({}, addDraft, { content: v }));
                }
              }),
              h(
                Button,
                {
                  tone: 'primary',
                  size: 'sm',
                  onClick: function () {
                    if (!addDraft.content.trim()) return;
                    var tNum = Number(addDraft.tier) || 3;
                    api('/inspector/memory-add', {
                      method: 'POST',
                      body: {
                        ownerId:
                          filter.ownerId === 'all'
                            ? filter.groupId
                              ? 'group:' + filter.groupId
                              : 'user:master'
                            : filter.ownerId,
                        scope: filter.scope === 'all' ? (filter.groupId ? 'group' : 'private') : filter.scope,
                        groupId: filter.groupId || '',
                        kind: addDraft.kind,
                        tier: tNum,
                        importance: tierCanonical(tNum),
                        content: addDraft.content
                      }
                    }).then(function (r) {
                      if (r && r.ok) {
                        setAddDraft(Object.assign({}, addDraft, { content: '', customTier: false }));
                        props.toast('已记下并入队向量化');
                        loadMemories();
                        loadPersons();
                      } else {
                        props.toast((r && r.error) || '写入失败', 'err');
                      }
                    });
                  }
                },
                '手动记下'
              )
            ),
            items.length === 0
              ? h('div', { className: 'fc-empty' }, '当前条件下暂无记忆')
              : h(
                  'div',
                  { className: 'fc-list' },
                  items.map(function (m) {
                    var vec = vecBadgeOf(m);
                    var isEdit = editing && editing.id === m.id;
                    var tierInfo = getMemoryTier(m.importance);
                    if (isEdit) {
                      return h(
                        'div',
                        { key: m.id, className: 'fc-item' },
                        h(Area, {
                          rows: 2,
                          value: editing.content,
                          onChange: function (v) {
                            setEditing(Object.assign({}, editing, { content: v }));
                          }
                        }),
                        h(
                          'div',
                          { className: 'fc-row-ctrl' },
                          h(Select, {
                            value: editing.kind,
                            width: '105px',
                            options: Object.keys(MEM_KIND_LABELS).map(function (k) {
                              return { value: k, label: MEM_KIND_LABELS[k] };
                            }),
                            onChange: function (v) {
                              setEditing(Object.assign({}, editing, { kind: v }));
                            }
                          }),
                          h(Select, {
                            value: editing.scope,
                            width: '110px',
                            options: [
                              { value: 'private', label: 'private' },
                              { value: 'group', label: 'group' },
                              { value: 'shared', label: 'shared' }
                            ],
                            onChange: function (v) {
                              setEditing(Object.assign({}, editing, { scope: v }));
                            }
                          }),
                          h(Input, {
                            value: editing.keywords,
                            width: '180px',
                            placeholder: '关键词',
                            onChange: function (v) {
                              setEditing(Object.assign({}, editing, { keywords: v }));
                            }
                          }),
                          h(Select, {
                            value: String(editing.tier || getMemoryTier(editing.importance).tier),
                            width: '132px',
                            options: MEMORY_TIERS.slice()
                              .reverse()
                              .map(function (t) {
                                return { value: String(t.tier), label: t.tier + '★ ' + t.label };
                              }),
                            onChange: function (v) {
                              setEditing(Object.assign({}, editing, { tier: v, importance: String(tierCanonical(v)) }));
                            }
                          }),
                          h(
                            Button,
                            {
                              size: 'sm',
                              onClick: function () {
                                setEditing(null);
                              }
                            },
                            '取消'
                          ),
                          h(
                            Button,
                            {
                              size: 'sm',
                              tone: 'primary',
                              onClick: function () {
                                api('/inspector/memory-edit', {
                                  method: 'POST',
                                  body: {
                                    id: editing.id,
                                    content: editing.content,
                                    kind: editing.kind,
                                    scope: editing.scope,
                                    keywords: editing.keywords,
                                    importance: tierCanonical(editing.tier || getMemoryTier(editing.importance).tier)
                                  }
                                }).then(function (r) {
                                  if (r && r.ok) {
                                    setEditing(null);
                                    props.toast(r.replaced ? '已纠错更新（原记忆已保留归档）' : '已保存元信息');
                                    loadMemories();
                                  } else {
                                    props.toast((r && r.error) || '修改失败', 'err');
                                  }
                                });
                              }
                            },
                            '保存更改'
                          )
                        )
                      );
                    }

                    var isNbOpen = openNb && openNb.id === m.id;
                    return h(
                      React.Fragment,
                      { key: m.id },
                      h(
                        'div',
                        { className: 'fc-mem-row' },
                        bulkMode &&
                          h('input', {
                            type: 'checkbox',
                            className: 'fc-check',
                            checked: Boolean(selectedMap[m.id]),
                            onChange: function (e) {
                              var next = Object.assign({}, selectedMap);
                              next[m.id] = e.target.checked;
                              setSelectedMap(next);
                            }
                          }),
                        h(
                          'div',
                          { className: 'fc-mem-main' },
                          h('div', { className: 'fc-mem-text' }, m.content),
                          h(
                            'div',
                            { className: 'fc-mem-meta' },
                            h(Tag, { tone: 'accent' }, MEM_KIND_LABELS[m.kind] || m.kind),
                            h(Tag, null, m.scope + (m.group_id ? ':' + m.group_id : '')),
                            m.ownerName ? h(Tag, null, m.ownerName) : null,
                            h(
                              'span',
                              {
                                className: 'fc-tier-badge',
                                'data-tier': String(tierInfo.tier),
                                title: tierInfo.tier + '★ ' + tierInfo.label + '（分值 ' + Number(m.importance || 0.44).toFixed(2) + '）· ' + tierInfo.desc
                              },
                              h(
                                'span',
                                { className: 'fc-tier-stars' },
                                '★'.repeat(tierInfo.tier),
                                tierInfo.tier < 5 && h('span', { className: 'fc-tier-empty' }, '☆'.repeat(5 - tierInfo.tier))
                              ),
                              h('span', null, tierInfo.shortLabel)
                            ),
                            h(State, { tone: vec.tone, label: vec.text }),
                            h('span', null, '更新 ' + fmtTime(m.updated_at || m.created_at))
                          )
                        ),
                        h(
                          'div',
                          { className: 'fc-row-ctrl' },
                          m.status === 'active'
                            ? h(
                                React.Fragment,
                                null,
                                h(
                                  Button,
                                  {
                                    size: 'sm',
                                    tone: isNbOpen ? 'primary' : 'default',
                                    onClick: function () {
                                      if (isNbOpen) {
                                        setOpenNb({ id: '', items: [] });
                                        return;
                                      }
                                      api(
                                        '/graph/neighbors?memoryId=' +
                                          encodeURIComponent(m.id) +
                                          '&ownerId=' +
                                          encodeURIComponent(m.owner_id || 'user:master') +
                                          '&scope=' +
                                          encodeURIComponent(m.scope || 'private') +
                                          '&groupId=' +
                                          encodeURIComponent(m.group_id || '')
                                      ).then(function (r) {
                                        if (r && r.ok) setOpenNb({ id: m.id, items: r.neighbors || [] });
                                      });
                                    }
                                  },
                                  isNbOpen ? '收起图谱' : '图谱'
                                ),
                                h(
                                  Button,
                                  {
                                    size: 'sm',
                                    onClick: function () {
                                      setEditing({
                                        id: m.id,
                                        content: m.content || '',
                                        kind: m.kind || 'fact',
                                        scope: m.scope || 'private',
                                        keywords: m.keywords || '',
                                        tier: String(tierInfo.tier),
                                        importance: Number(m.importance || 0.44).toFixed(2)
                                      });
                                    }
                                  },
                                  '编辑'
                                ),
                                h(ConfirmButton, {
                                  label: '删',
                                  onConfirm: function () {
                                    api('/memories/' + encodeURIComponent(m.id), { method: 'DELETE' }).then(function (r) {
                                      if (r && r.ok) {
                                        props.toast('已移入回收档（可在「已改/已删」恢复）');
                                        loadMemories();
                                        loadPersons();
                                      }
                                    });
                                  }
                                })
                              )
                            : h(
                                Button,
                                {
                                  size: 'sm',
                                  tone: 'primary',
                                  onClick: function () {
                                    api('/inspector/memory-restore', { method: 'POST', body: { id: m.id } }).then(function (r) {
                                      if (r && r.ok) {
                                        props.toast('已恢复该条记忆');
                                        loadMemories();
                                        loadPersons();
                                      }
                                    });
                                  }
                                },
                                '恢复'
                              )
                        )
                      ),
                      isNbOpen &&
                        h(
                          'div',
                          { className: 'fc-item', style: { marginLeft: '14px' } },
                          !openNb.items || openNb.items.length === 0
                            ? h('div', { className: 'fc-row-help' }, '暂无同分区图谱关联边（完成向量化或点击「补全四图边」后生效）')
                            : openNb.items.map(function (nb) {
                                return h(
                                  'div',
                                  { key: nb.id, className: 'fc-mem-meta', style: { padding: '3px 0' } },
                                  h(Tag, { tone: 'accent' }, (EDGE_LABELS[nb.edgeType] || nb.edgeType) + ' ' + Number(nb.edgeWeight || 0).toFixed(2)),
                                  nb.edgeReason ? h(Tag, null, nb.edgeReason) : null,
                                  h('span', { style: { color: 'var(--fc-text)' } }, nb.content)
                                );
                              })
                        )
                    );
                  })
                ),
            (data.total || 0) > 60 &&
              h(
                'div',
                { className: 'fc-row-ctrl' },
                h(
                  Button,
                  {
                    size: 'sm',
                    disabled: filter.page <= 0,
                    onClick: function () {
                      updateFilter({ page: filter.page - 1 });
                    }
                  },
                  '上一页'
                ),
                h('span', { className: 'fc-row-help' }, '第 ' + (filter.page + 1) + ' / ' + Math.ceil(data.total / 60) + ' 页'),
                h(
                  Button,
                  {
                    size: 'sm',
                    disabled: (filter.page + 1) * 60 >= data.total,
                    onClick: function () {
                      updateFilter({ page: filter.page + 1 });
                    }
                  },
                  '下一页'
                )
              )
          )
        )
      );
    }

    function PeopleRelationsTab(props) {
      var listState = React.useState([]);
      var persons = listState[0];
      var setPersons = listState[1];
      var privState = React.useState([]);
      var privatePersons = privState[0];
      var setPrivatePersons = privState[1];
      var gmState = React.useState([]);
      var groupMembers = gmState[0];
      var setGroupMembers = gmState[1];
      var catState = React.useState('private');
      var viewCat = catState[0];
      var setViewCat = catState[1];
      var selState = React.useState('user:master');
      var ownerId = selState[0];
      var setOwnerId = selState[1];
      var detailState = React.useState(null);
      var detail = detailState[0];
      var setDetail = detailState[1];
      var formState = React.useState(null);
      var form = formState[0];
      var setForm = formState[1];
      var searchState = React.useState('');
      var personQ = searchState[0];
      var setPersonQ = searchState[1];
      var newOpenState = React.useState(false);
      var newOpen = newOpenState[0];
      var setNewOpen = newOpenState[1];
      var newDraftState = React.useState({ displayName: '', qqUin: '', aliases: '', bio: '', relationStage: 'acquaintance', relationRole: 'unspecified' });
      var newDraft = newDraftState[0];
      var setNewDraft = newDraftState[1];
      var dialDraftState = React.useState({ nickname: '', lengthPref: 'balanced', catchphrases: '', insideJokes: '' });
      var dialDraft = dialDraftState[0];
      var setDialDraft = dialDraftState[1];
      var edgeDraftState = React.useState({ b: '', kind: 'knows', weight: '0.6', evidence: '' });
      var edgeDraft = edgeDraftState[0];
      var setEdgeDraft = edgeDraftState[1];

      function loadList(targetCat) {
        var cat = targetCat || viewCat;
        api('/inspector/persons').then(function (r) {
          if (r && r.ok) {
            var all = r.persons || [];
            var priv = r.privatePersons || all;
            var grpM = r.groupMembers || [];
            setPersons(all);
            setPrivatePersons(priv);
            setGroupMembers(grpM);
            var activeList = cat === 'group_only' ? grpM : priv;
            if (activeList.length > 0 && !activeList.some(function (x) { return x.ownerId === ownerId; })) {
              setOwnerId(activeList[0].ownerId);
            }
          }
        });
      }

      function loadDetail(oid) {
        if (!oid) return;
        api('/inspector/person?ownerId=' + encodeURIComponent(oid)).then(function (r) {
          if (r && r.ok && r.person) {
            setDetail(r);
            var p = r.person;
            setForm({
              displayName: p.displayName || '',
              qqUin: p.qqUin || '',
              aliases: p.aliases || '',
              bio: p.bio || '',
              relationStage: p.relationStage || 'acquaintance',
              relationRole: p.relationRole || (p.isMaster ? 'master' : 'unspecified'),
              attachmentStyle: p.attachmentStyle || 'secure',
              customRelationNote: p.customRelationNote || '',
              affinity: String(Number(valueOr(p.affinity, 0.35)).toFixed(2)),
              trustScore: String(Number(valueOr(p.trustScore, 0.5)).toFixed(2)),
              intimacyScore: String(Number(valueOr(p.intimacyScore, 0.35)).toFixed(2)),
              dependence: String(Number(valueOr(p.dependence, 0.2)).toFixed(2)),
              respect: String(Number(valueOr(p.respect, 0.5)).toFixed(2)),
              tension: String(Number(valueOr(p.tension, 0)).toFixed(2)),
              moodPct: Number.isFinite(Number(p.moodPct)) ? Math.round(Number(p.moodPct)) : 60
            });
            var dl = r.dialect || {};
            setDialDraft({
              nickname: dl.nickname || '',
              lengthPref: dl.lengthPref || 'balanced',
              catchphrases: Array.isArray(dl.catchphrases) ? dl.catchphrases.join('，') : '',
              insideJokes: Array.isArray(dl.insideJokes) ? dl.insideJokes.join('，') : ''
            });
          } else {
            setDetail(null);
          }
        });
      }

      React.useEffect(loadList, []);
      React.useEffect(
        function () {
          loadDetail(ownerId);
        },
        [ownerId]
      );

      var p = detail && detail.person;
      var shownList = viewCat === 'group_only' ? groupMembers : privatePersons;
      var qClean = String(personQ || '').trim().toLowerCase();
      var filteredShown = shownList.filter(function (x) {
        if (!qClean) return true;
        return (
          String(x.displayName || '').toLowerCase().indexOf(qClean) >= 0 ||
          String(x.qqUin || '').toLowerCase().indexOf(qClean) >= 0 ||
          String(x.aliases || '').toLowerCase().indexOf(qClean) >= 0 ||
          String(x.ownerId || '').toLowerCase().indexOf(qClean) >= 0
        );
      });
      var curPersonMeta = null;
      for (var pi = 0; pi < persons.length; pi += 1) {
        if (persons[pi].ownerId === ownerId) {
          curPersonMeta = persons[pi];
          break;
        }
      }
      return h(
        React.Fragment,
        null,
        h(
          Group,
          {
            title: '人物与关系档案 (私聊 ' + privatePersons.length + ' 人 · 仅群聊 ' + groupMembers.length + ' 人)',
            desc: '私聊人物与群聊群友分栏管理：搜索快选、新建档案、调整称呼/QQ/别称/简介、亲密阶段与历史记忆',
            extra: h(
              'div',
              { className: 'fc-row-ctrl' },
              h(
                Button,
                {
                  size: 'sm',
                  tone: newOpen ? 'primary' : 'default',
                  onClick: function () { setNewOpen(!newOpen); }
                },
                newOpen ? '收起新建' : '+ 新建人物'
              ),
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () {
                    loadList(viewCat);
                    loadDetail(ownerId);
                  }
                },
                '刷新档案'
              )
            )
          },
          newOpen &&
            h(
              Row,
              { stack: true, label: '快速新建人物档案' },
              h(
                'div',
                { className: 'fc-row-ctrl', style: { width: '100%' } },
                h(Input, { value: newDraft.displayName, width: '150px', placeholder: '称呼 (必填)', onChange: function (v) { setNewDraft(Object.assign({}, newDraft, { displayName: v })); } }),
                h(Input, { value: newDraft.qqUin, mono: true, width: '140px', placeholder: 'QQ 号 (可选)', onChange: function (v) { setNewDraft(Object.assign({}, newDraft, { qqUin: v })); } }),
                h(Input, { value: newDraft.aliases, width: '140px', placeholder: '别称/外号 (可选)', onChange: function (v) { setNewDraft(Object.assign({}, newDraft, { aliases: v })); } }),
                h(Select, {
                  value: newDraft.relationStage,
                  width: '125px',
                  options: Object.keys(STAGE_LABELS).map(function (k) { return { value: k, label: STAGE_LABELS[k] }; }),
                  onChange: function (v) { setNewDraft(Object.assign({}, newDraft, { relationStage: v })); }
                }),
                h(Select, {
                  value: newDraft.relationRole,
                  width: '165px',
                  options: Object.keys(ROLE_LABELS).map(function (k) { return { value: k, label: ROLE_LABELS[k] }; }),
                  onChange: function (v) { setNewDraft(Object.assign({}, newDraft, { relationRole: v })); }
                }),
                h(Input, { value: newDraft.bio, width: '200px', placeholder: '一句话简介 (可选)', onChange: function (v) { setNewDraft(Object.assign({}, newDraft, { bio: v })); } }),
                h(
                  Button,
                  {
                    tone: 'primary',
                    size: 'sm',
                    onClick: function () {
                      api('/inspector/person/create', { method: 'POST', body: newDraft }).then(function (r) {
                        if (r && r.ok) {
                          props.toast('已创建人物：' + r.displayName, 'ok');
                          setNewDraft({ displayName: '', qqUin: '', aliases: '', bio: '', relationStage: 'acquaintance', relationRole: 'unspecified' });
                          setNewOpen(false);
                          setViewCat('private');
                          loadList('private');
                          setOwnerId(r.ownerId);
                        } else {
                          props.toast((r && r.error) || '创建失败', 'err');
                        }
                      });
                    }
                  },
                  '确认创建'
                )
              )
            ),
          h(
            Row,
            { stack: true, label: '人物分类、搜索与快速切换' },
            h(
              'div',
              { className: 'fc-toolbar' },
              h(Seg, {
                value: viewCat,
                options: [
                  { value: 'private', label: '私聊人物 (' + privatePersons.length + ')' },
                  { value: 'group_only', label: '仅群聊群友 (' + groupMembers.length + ')' }
                ],
                onChange: function (v) {
                  setViewCat(v);
                  var nextList = v === 'group_only' ? groupMembers : privatePersons;
                  if (nextList.length > 0 && !nextList.some(function (x) { return x.ownerId === ownerId; })) {
                    setOwnerId(nextList[0].ownerId);
                  }
                }
              }),
              h(Input, {
                value: personQ,
                width: '210px',
                placeholder: '搜称呼 / QQ / 别称…',
                onChange: setPersonQ
              })
            ),
            filteredShown.length === 0
              ? h('div', { className: 'fc-empty' }, '该分类暂无匹配人物')
              : h(
                  'div',
                  { className: 'fc-pills-bar' },
                  filteredShown.slice(0, 24).map(function (x) {
                    return h(
                      'button',
                      {
                        key: x.ownerId,
                        type: 'button',
                        className: 'fc-filter-pill',
                        'data-active': x.ownerId === ownerId ? 'true' : 'false',
                        onClick: function () { setOwnerId(x.ownerId); }
                      },
                      (x.isMaster ? '主人 · ' : '') +
                        (x.isShieldedBot ? '[已屏蔽] ' : '') +
                        x.displayName +
                        (x.qqUin ? ' (' + x.qqUin + ')' : '')
                    );
                  })
                )
          )
        ),
        p &&
          form &&
          h(
            Group,
            {
              title: p.displayName + (p.isMaster ? '（主人）' : '') + (curPersonMeta && curPersonMeta.isShieldedBot ? ' · 已屏蔽鱼' : ''),
              desc:
                (p.qqUin ? 'QQ ' + p.qqUin + ' · ' : '') +
                (curPersonMeta ? '私聊 ' + (curPersonMeta.privateCount || 0) + ' 条 · 群聊 ' + (curPersonMeta.groupCount || 0) + ' 条 · ' : '') +
                '初识 ' +
                fmtTime(p.createdAt) +
                ' · 最近更新 ' +
                fmtTime(p.updatedAt),
              extra: h(
                Button,
                {
                  tone: 'primary',
                  size: 'sm',
                  onClick: function () {
                    api('/inspector/person', {
                      method: 'POST',
                      body: {
                        ownerId: p.ownerId,
                        displayName: form.displayName,
                        qqUin: form.qqUin,
                        aliases: form.aliases,
                        bio: form.bio,
                        relationStage: form.relationStage,
                        relationRole: form.relationRole,
                        attachmentStyle: form.attachmentStyle,
                        customRelationNote: form.customRelationNote,
                        affinity: Number(form.affinity),
                        trustScore: Number(form.trustScore),
                        intimacyScore: Number(form.intimacyScore),
                        dependence: Number(form.dependence),
                        respect: Number(form.respect),
                        tension: Number(form.tension),
                        moodPct: Number(form.moodPct)
                      }
                    }).then(function (r) {
                      if (r && r.ok) {
                        props.toast('人物信息与关系已保存');
                        loadList();
                        loadDetail(p.ownerId);
                      } else {
                        props.toast((r && r.error) || '保存失败', 'err');
                      }
                    });
                  }
                },
                '保存人物设定'
              )
            },
            h(
              Row,
              { stack: true, label: '基本信息（称呼 / QQ / 别称 / 一句话简介）' },
              h(
                'div',
                { className: 'fc-row-ctrl', style: { width: '100%' } },
                h(Input, {
                  value: form.displayName,
                  width: '160px',
                  placeholder: '称呼 (displayName)',
                  onChange: function (v) { setForm(Object.assign({}, form, { displayName: v })); }
                }),
                h(Input, {
                  value: form.qqUin,
                  mono: true,
                  width: '140px',
                  placeholder: 'QQ 号 (可选)',
                  onChange: function (v) { setForm(Object.assign({}, form, { qqUin: v })); }
                }),
                h(Input, {
                  value: form.aliases,
                  width: '180px',
                  placeholder: '别称/外号（逗号分隔）',
                  onChange: function (v) { setForm(Object.assign({}, form, { aliases: v })); }
                })
              ),
              h(Input, {
                value: form.bio,
                width: '100%',
                placeholder: '一句话备注/身份说明（例：同组写前端的朋友、经常一起打本）',
                onChange: function (v) { setForm(Object.assign({}, form, { bio: v })); }
              })
            ),
            h(
              Row,
              { stack: true, label: '多维关系定义（10 阶段 · 12 社会定位 · 4 依恋倾向 · 相处备注）' },
              h(
                'div',
                { className: 'fc-row-ctrl', style: { width: '100%' } },
                h(Select, {
                  value: form.relationStage,
                  width: '145px',
                  options: Object.keys(STAGE_LABELS).map(function (k) {
                    return { value: k, label: STAGE_LABELS[k] };
                  }),
                  onChange: function (v) {
                    setForm(Object.assign({}, form, { relationStage: v }));
                  }
                }),
                h(Select, {
                  value: form.relationRole,
                  width: '185px',
                  options: Object.keys(ROLE_LABELS).map(function (k) {
                    return { value: k, label: ROLE_LABELS[k] };
                  }),
                  onChange: function (v) {
                    setForm(Object.assign({}, form, { relationRole: v }));
                  }
                }),
                h(Select, {
                  value: form.attachmentStyle,
                  width: '135px',
                  options: Object.keys(ATTACHMENT_LABELS).map(function (k) {
                    return { value: k, label: ATTACHMENT_LABELS[k] };
                  }),
                  onChange: function (v) {
                    setForm(Object.assign({}, form, { attachmentStyle: v }));
                  }
                }),
                (Number(form.tension) >= 0.35 || form.relationStage === 'strained' || form.relationStage === 'guarded') &&
                  h(
                    Button,
                    {
                      size: 'sm',
                      onClick: function () {
                        api('/inspector/person/reconcile', { method: 'POST', body: { ownerId: p.ownerId } }).then(function (r) {
                          if (r && r.ok) {
                            props.toast('关系张力已缓和');
                            loadDetail(p.ownerId);
                            loadList();
                          } else {
                            props.toast((r && r.error) || '和解失败', 'err');
                          }
                        });
                      }
                    },
                    '缓和关系 / 和解'
                  )
              ),
              h(Input, {
                value: form.customRelationNote,
                width: '100%',
                placeholder: '相处备注（例：总一起打本的老搭子、半夜爱分享歌单，不超过 80 字）',
                onChange: function (v) {
                  setForm(Object.assign({}, form, { customRelationNote: v }));
                }
              })
            ),
            h(
              Row,
              { stack: true, label: '六维关系 + 实时心情滑块调参（0–100%）' },
              h(
                'div',
                { className: 'fc-slider-grid' },
                [
                  { key: 'affinity', label: '好感度', min: 0, max: 100 },
                  { key: 'trustScore', label: '信任度', min: 0, max: 100 },
                  { key: 'intimacyScore', label: '亲密度', min: 0, max: 100 },
                  { key: 'dependence', label: '依赖度', min: 0, max: 100 },
                  { key: 'respect', label: '尊重度', min: 0, max: 100 },
                  { key: 'tension', label: '摩擦张力', min: 0, max: 100 }
                ].map(function (item) {
                  var pct = Math.max(0, Math.min(100, Math.round(Number(form[item.key] || 0) * 100)));
                  return h(
                    'div',
                    { key: item.key, className: 'fc-slider-card' },
                    h('span', { className: 'fc-row-help', style: { minWidth: '58px', marginTop: 0 } }, item.label),
                    h('input', {
                      type: 'range',
                      min: item.min,
                      max: item.max,
                      step: 1,
                      value: pct,
                      className: 'fc-slider',
                      style: { flex: 1 },
                      onChange: function (e) {
                        var patch = {};
                        patch[item.key] = String((Number(e.target.value) / 100).toFixed(2));
                        setForm(Object.assign({}, form, patch));
                      }
                    }),
                    h('span', { className: 'fc-mono fc-row-help', style: { minWidth: '42px', textAlign: 'right', marginTop: 0 } }, pct + '%')
                  );
                }),
                (function () {
                  var mp = Math.max(0, Math.min(100, Math.round(Number(valueOr(form.moodPct, 60)))));
                  var mLabel = mp < 25 ? '低落' : mp < 45 ? '小别扭' : mp < 65 ? '平静' : mp < 83 ? '不错' : '开心';
                  return h(
                    'div',
                    { className: 'fc-slider-card' },
                    h('span', { className: 'fc-row-help', style: { minWidth: '58px', marginTop: 0 } }, '实时心情'),
                    h('input', {
                      type: 'range',
                      min: 0,
                      max: 100,
                      step: 1,
                      value: mp,
                      className: 'fc-slider',
                      style: { flex: 1 },
                      onChange: function (e) {
                        setForm(Object.assign({}, form, { moodPct: Number(e.target.value) }));
                      }
                    }),
                    h('span', { className: 'fc-mono fc-row-help', style: { minWidth: '84px', textAlign: 'right', marginTop: 0 } }, mp + '%·' + mLabel)
                  );
                })()
              )
            ),
            detail.entities &&
              detail.entities.length > 0 &&
              h(
                Row,
                { stack: true, label: '关联实体图谱' },
                h(
                  'div',
                  { className: 'fc-pill-wrap' },
                  detail.entities.map(function (e) {
                    return h(Tag, { key: e.entity_key, tone: 'accent' }, (e.display_name || e.entity_key) + ' ×' + (e.cnt || 1));
                  })
                )
              ),
            ((detail.affect && detail.affect.emotion) || (detail.relationEvents && detail.relationEvents.length > 0)) &&
              h(
                Row,
                { stack: true, label: '最近心情与亲密变动' },
                detail.affect &&
                  detail.affect.emotion &&
                  h(
                    'div',
                    { className: 'fc-pill-wrap', style: { marginBottom: '6px' } },
                    h(Tag, { tone: 'accent' }, '心情 ' + (Number.isFinite(Number(detail.person && detail.person.moodPct)) ? detail.person.moodPct : 60) + '% · ' + ((detail.person && detail.person.moodTier) || detail.affect.emotion)),
                    detail.affect.updatedAt && h('span', { className: 'fc-row-help' }, '更新于 ' + fmtTime(detail.affect.updatedAt))
                  ),
                detail.relationEvents &&
                  detail.relationEvents.length > 0 &&
                  h(
                    'div',
                    { className: 'fc-list' },
                    detail.relationEvents.slice(0, 5).map(function (ev) {
                      var da = Number(ev.delta_affinity || 0);
                      var daLabel = (da >= 0 ? '+' : '') + da.toFixed(3);
                      return h(
                        'div',
                        { key: ev.id, className: 'fc-item-head' },
                        h('span', null, ev.reason || '关系更新'),
                        h('span', { className: 'fc-row-help fc-mono' }, '好感 ' + daLabel + ' · ' + fmtTime(ev.created_at))
                      );
                    })
                  )
              ),
            !p.isMaster &&
              h(
                Row,
                { label: '高危清理（非主人）' },
                h(ConfirmButton, {
                  label: '清空此人记忆并删除人物卡',
                  confirmLabel: '确认永久删除人物卡',
                  onConfirm: function () {
                    api('/inspector/person/delete', { method: 'POST', body: { ownerId: p.ownerId } }).then(function (r) {
                      if (r && r.ok) {
                        props.toast('已删除人物档案及关联记录');
                        loadList();
                      } else {
                        props.toast((r && r.error) || '删除失败', 'err');
                      }
                    });
                  }
                })
              )
          ),
        p &&
          h(
            Group,
            {
              title: '分人口癖与表面风格默契 (person_dialect & style_profiles)',
              desc: '针对此人单独调整称呼、偏好的长短节奏、常挂嘴边的词与你们之间的内部梗',
              collapsible: true,
              defaultOpen: false,
              badge: detail && detail.styleProfile ? ('样本 ' + (detail.styleProfile.samples || 0) + ' · α=' + Number(detail.styleProfile.alpha || 0.15).toFixed(2)) : '口癖调参',
              extra: h(
                Button,
                {
                  size: 'sm',
                  tone: 'primary',
                  onClick: function () {
                    api('/inspector/person/dialect', {
                      method: 'POST',
                      body: {
                        ownerId: p.ownerId,
                        nickname: dialDraft.nickname,
                        lengthPref: dialDraft.lengthPref,
                        catchphrases: dialDraft.catchphrases,
                        insideJokes: dialDraft.insideJokes
                      }
                    }).then(function (r) {
                      if (r && r.ok) {
                        props.toast('分人口癖与长度偏好已保存');
                        loadDetail(p.ownerId);
                      } else {
                        props.toast((r && r.error) || '保存失败', 'err');
                      }
                    });
                  }
                },
                '保存口癖'
              )
            },
            h(
              Row,
              { label: '专属称呼与对话长短偏好' },
              h(Input, {
                value: dialDraft.nickname,
                width: '170px',
                placeholder: '对TA的习惯称呼',
                onChange: function (v) { setDialDraft(Object.assign({}, dialDraft, { nickname: v })); }
              }),
              h(Select, {
                value: dialDraft.lengthPref,
                width: '150px',
                options: [
                  { value: 'short', label: '偏短干脆 (short)' },
                  { value: 'balanced', label: '长短均衡 (balanced)' },
                  { value: 'detailed', label: '细致展开 (detailed)' }
                ],
                onChange: function (v) { setDialDraft(Object.assign({}, dialDraft, { lengthPref: v })); }
              })
            ),
            h(
              Row,
              { stack: true, label: '常挂嘴边 / 专属默契梗（逗号分隔）' },
              h(
                'div',
                { className: 'fc-row-ctrl', style: { width: '100%' } },
                h(Input, {
                  value: dialDraft.catchphrases,
                  width: '260px',
                  placeholder: '口癖/习惯词（例：确实，行吧）',
                  onChange: function (v) { setDialDraft(Object.assign({}, dialDraft, { catchphrases: v })); }
                }),
                h(Input, {
                  value: dialDraft.insideJokes,
                  width: '280px',
                  placeholder: '内部默契梗（例：周三买奶茶）',
                  onChange: function (v) { setDialDraft(Object.assign({}, dialDraft, { insideJokes: v })); }
                })
              )
            )
          ),
        p &&
          h(
            Group,
            {
              title: '人物关系网 (person_edges · ' + ((detail && detail.personEdges && detail.personEdges.length) || 0) + ' 条边)',
              desc: '记录此人与周围其他人的社交连线（群友/死党/对手/亲属），防止张冠李戴',
              collapsible: true,
              defaultOpen: false,
              badge: ((detail && detail.personEdges && detail.personEdges.length) || 0) + ' 条连线'
            },
            h(
              Row,
              { stack: true, label: '新增社交关系连线' },
              h(
                'div',
                { className: 'fc-row-ctrl', style: { width: '100%' } },
                h(Select, {
                  value: edgeDraft.b,
                  width: '190px',
                  options: [{ value: '', label: '选择关联人物…' }].concat(
                    persons.filter(function (x) { return x.ownerId !== p.ownerId; }).slice(0, 50).map(function (x) {
                      return { value: x.ownerId, label: x.displayName + (x.qqUin ? ' (' + x.qqUin + ')' : '') };
                    })
                  ),
                  onChange: function (v) { setEdgeDraft(Object.assign({}, edgeDraft, { b: v })); }
                }),
                h(Select, {
                  value: edgeDraft.kind,
                  width: '135px',
                  options: Object.keys(PERSON_EDGE_LABELS).map(function (k) { return { value: k, label: PERSON_EDGE_LABELS[k] }; }),
                  onChange: function (v) { setEdgeDraft(Object.assign({}, edgeDraft, { kind: v })); }
                }),
                h(Input, {
                  value: edgeDraft.evidence,
                  width: '210px',
                  placeholder: '依据备注（例：同在前端群互怼）',
                  onChange: function (v) { setEdgeDraft(Object.assign({}, edgeDraft, { evidence: v })); }
                }),
                h(
                  Button,
                  {
                    size: 'sm',
                    tone: 'primary',
                    onClick: function () {
                      if (!edgeDraft.b) return;
                      api('/inspector/person/edge', {
                        method: 'POST',
                        body: {
                          a: p.ownerId,
                          b: edgeDraft.b,
                          kind: edgeDraft.kind,
                          weight: Number(edgeDraft.weight) || 0.6,
                          evidence: edgeDraft.evidence
                        }
                      }).then(function (r) {
                        if (r && r.ok) {
                          setEdgeDraft({ b: '', kind: edgeDraft.kind, weight: '0.6', evidence: '' });
                          props.toast('关系网连线已添加');
                          loadDetail(p.ownerId);
                        } else {
                          props.toast((r && r.error) || '添加失败', 'err');
                        }
                      });
                    }
                  },
                  '添加连线'
                )
              )
            ),
            detail && detail.personEdges && detail.personEdges.length > 0
              ? h(
                  Row,
                  { stack: true },
                  h(
                    'div',
                    { className: 'fc-list' },
                    detail.personEdges.map(function (ed, eidx) {
                      var peerId = ed.a === p.ownerId ? ed.b : ed.a;
                      var peerObj = persons.find(function (x) { return x.ownerId === peerId; });
                      return h(
                        'div',
                        { key: 'ed-' + eidx, className: 'fc-item-head' },
                        h(
                          'div',
                          { className: 'fc-row-ctrl' },
                          h(Tag, { tone: 'accent' }, PERSON_EDGE_LABELS[ed.kind] || ed.kind),
                          h('strong', null, peerObj ? peerObj.displayName : peerId),
                          ed.evidence ? h('span', { className: 'fc-row-help' }, ed.evidence) : null
                        ),
                        h(ConfirmButton, {
                          label: '删除',
                          onConfirm: function () {
                            api('/inspector/person/edge/delete', {
                              method: 'POST',
                              body: { a: ed.a, b: ed.b, kind: ed.kind }
                            }).then(function () {
                              props.toast('已删除关系连线');
                              loadDetail(p.ownerId);
                            });
                          }
                        })
                      );
                    })
                  )
                )
              : h('div', { className: 'fc-empty' }, '暂无人物关系网连线')
          ),
        detail &&
          h(
            Group,
            {
              title: '已改掉 / 已删除的历史记忆（' + ((detail.outdated && detail.outdated.length) || 0) + ' 条，支持一键恢复）',
              collapsible: true,
              defaultOpen: false,
              badge: ((detail.outdated && detail.outdated.length) || 0) + ' 条'
            },
            !detail.outdated || detail.outdated.length === 0
              ? h('div', { className: 'fc-empty' }, '暂无被替换或删除的历史记忆')
              : h(
                  Row,
                  { stack: true },
                  h(
                    'div',
                    { className: 'fc-list' },
                    detail.outdated.map(function (m) {
                      return h(
                        'div',
                        { key: m.id, className: 'fc-mem-row' },
                        h(
                          'div',
                          { className: 'fc-mem-main' },
                          h('div', { className: 'fc-mem-text' }, m.content),
                          h(
                            'div',
                            { className: 'fc-mem-meta' },
                            h(Tag, { tone: m.status === 'superseded' ? 'warn' : 'err' }, m.status === 'superseded' ? '已替换归档' : '已删除'),
                            h(Tag, null, MEM_KIND_LABELS[m.kind] || m.kind)
                          )
                        ),
                        h(
                          Button,
                          {
                            size: 'sm',
                            tone: 'primary',
                            onClick: function () {
                              api('/inspector/memory-restore', { method: 'POST', body: { id: m.id } }).then(function (r) {
                                if (r && r.ok) {
                                  props.toast('已恢复该记忆');
                                  loadDetail(ownerId);
                                  loadList();
                                }
                              });
                            }
                          },
                          '恢复'
                        )
                      );
                    })
                  )
                )
          )
      );
    }

    function RecallTestTab(props) {
      var pState = React.useState([]);
      var persons = pState[0];
      var setPersons = pState[1];
      var privState = React.useState([]);
      var privatePersons = privState[0];
      var setPrivatePersons = privState[1];
      var grpState = React.useState([]);
      var groups = grpState[0];
      var setGroups = grpState[1];
      var oState = React.useState('user:master');
      var ownerId = oState[0];
      var setOwnerId = oState[1];
      var gSwitch = React.useState(false);
      var inGroup = gSwitch[0];
      var setInGroup = gSwitch[1];
      var gidState = React.useState('');
      var groupId = gidState[0];
      var setGroupId = gidState[1];
      var qState = React.useState('');
      var queryText = qState[0];
      var setQueryText = qState[1];
      var busyState = React.useState(false);
      var busy = busyState[0];
      var setBusy = busyState[1];
      var resState = React.useState(null);
      var result = resState[0];
      var setResult = resState[1];
      var cfMoodState = React.useState('65');
      var cfMood = cfMoodState[0];
      var setCfMood = cfMoodState[1];
      var cfResState = React.useState(null);
      var cfRes = cfResState[0];
      var setCfRes = cfResState[1];
      var cfBusyState = React.useState(false);
      var cfBusy = cfBusyState[0];
      var setCfBusy = cfBusyState[1];

      React.useEffect(function () {
        api('/inspector/persons').then(function (r) {
          if (r && r.ok) {
            setPersons(r.persons || []);
            setPrivatePersons(r.privatePersons || r.persons || []);
            setGroups(r.groups || []);
          }
        });
      }, []);

      function runTest() {
        if (!queryText.trim()) return;
        setBusy(true);
        api('/memory/debug', {
          method: 'POST',
          body: { ownerId: ownerId, inGroup: inGroup, groupId: groupId, query: queryText }
        })
          .then(function (r) {
            if (r && r.ok) setResult(r);
            else props.toast((r && r.error) || '诊断失败', 'err');
          })
          .finally(function () {
            setBusy(false);
          });
      }

      function runCounterfactual() {
        setCfBusy(true);
        api('/debug/counterfactual', {
          method: 'POST',
          body: {
            ownerId: ownerId,
            inGroup: inGroup,
            groupId: groupId,
            userText: queryText || '今天突然下雨没带伞',
            moodPct: Number(cfMood) || 65
          }
        })
          .then(function (r) {
            if (r && r.ok) setCfRes(r.simulation || r);
            else props.toast((r && r.error) || '反事实推演失败', 'err');
          })
          .finally(function () {
            setCfBusy(false);
          });
      }

      return h(
        React.Fragment,
        null,
        h(
          Group,
          {
            title: '混合召回诊断器（BM25 + 语义向量 + Cue + 实体 + 隐私隔离）',
          desc: '模拟输入一句话，检验哪些记忆被想起、为什么落选，以及群聊模式下私密记忆如何被物理隔离',
          extra: result &&
            h(
              Tag,
              { tone: result.vectorUsed ? 'ok' : 'warn' },
              result.vectorUsed ? '关键词 + 18082 语义向量' : '仅关键词 (' + result.vecStatus + ')'
            )
        },
        h(
          Row,
          { label: '目标人物与模拟场景' },
          h(Select, {
            value: ownerId,
            width: '200px',
            options: (function () {
              var base = privatePersons.length ? privatePersons : persons;
              if (!inGroup) {
                return base.length
                  ? base.map(function (x) {
                      return { value: x.ownerId, label: (x.isMaster ? '[主人] ' : '') + x.displayName };
                    })
                  : [{ value: 'user:master', label: '主人 (user:master)' }];
              }
              var seen = {};
              var opts = [];
              base.forEach(function (x) {
                seen[x.ownerId] = true;
                opts.push({ value: x.ownerId, label: (x.isMaster ? '[主人] ' : '') + x.displayName });
              });
              groups.forEach(function (g) {
                if (!groupId || g.groupId === groupId) {
                  (g.speakers || []).forEach(function (sp) {
                    if (!seen[sp.ownerId]) {
                      seen[sp.ownerId] = true;
                      opts.push({ value: sp.ownerId, label: '[群友] ' + sp.displayName });
                    }
                  });
                }
              });
              return opts.length ? opts : [{ value: 'user:master', label: '主人 (user:master)' }];
            })(),
            onChange: setOwnerId
          }),
          h('span', { className: 'fc-row-help' }, '模拟在群里'),
          h(Switch, {
            checked: inGroup,
            onChange: function (v) {
              setInGroup(v);
              if (v && !groupId && groups.length > 0) {
                setGroupId(groups[0].groupId);
              }
            }
          }),
          inGroup &&
            groups.length > 0 &&
            h(Select, {
              value: groups.some(function (g) { return g.groupId === groupId; }) ? groupId : '',
              width: '180px',
              options: [{ value: '', label: '选择群聊 / 手填' }].concat(
                groups.map(function (g) {
                  return { value: g.groupId, label: g.displayName + ' (' + g.activeCount + '条)' };
                })
              ),
              onChange: function (v) {
                if (v) setGroupId(v);
              }
            }),
          inGroup &&
            h(Input, { value: groupId, mono: true, width: '130px', placeholder: '群号 groupId', onChange: setGroupId })
        ),
        h(
          Row,
          { stack: true, label: '假如对方说…' },
          h(
            'div',
            { className: 'fc-row-ctrl', style: { width: '100%' } },
            h(Input, {
              value: queryText,
              width: '420px',
              placeholder: '输入测试句子，按回车开始召回测试…',
              onChange: setQueryText,
              onKeyDown: function (e) {
                if (e.key === 'Enter') runTest();
              }
            }),
            h(Button, { tone: 'primary', size: 'sm', disabled: busy, onClick: runTest }, busy ? '检索中…' : '试一下')
          )
        ),
        result &&
          h(
            Row,
            { stack: true, label: '诊断结果' },
            inGroup &&
              h(
                Tag,
                { tone: 'warn' },
                '隐私护栏生效：已物理排除此人 ' + (result.excludedPrivateCount || 0) + ' 条私密记忆'
              ),
            result.memewikiHit && h(Tag, { tone: 'accent' }, '触发梗百科：' + result.memewikiHit.title),
            result.worldbookHits &&
              result.worldbookHits.length > 0 &&
              h(Tag, { tone: 'accent' }, '触发世界书：' + result.worldbookHits.map(function (w) { return w.name; }).join('、')),
            result.recalled.length === 0
              ? h('div', { className: 'fc-empty' }, '本次没有召回到达标的记忆')
              : h(
                  'div',
                  { className: 'fc-list' },
                  result.recalled.map(function (m) {
                    return h(
                      'div',
                      { key: 'rec-' + m.id, className: 'fc-mem-row' },
                      h(
                        'div',
                        { className: 'fc-mem-main' },
                        h('div', { className: 'fc-mem-text' }, m.content),
                        h(
                          'div',
                          { className: 'fc-mem-meta' },
                          h(Tag, { tone: 'ok' }, '#' + m.rank + ' 入选'),
                          m.graphEdge ? h(Tag, { tone: 'accent' }, '图边 · ' + (EDGE_LABELS[m.graphEdge.edgeType] || m.graphEdge.edgeType)) : null,
                          h('span', { className: 'fc-mono' }, '分=' + m.score + ' 衰=' + m.decay),
                          h('span', null, m.why)
                        )
                      )
                    );
                  }),
                  (result.others || []).map(function (m) {
                    return h(
                      'div',
                      { key: 'oth-' + m.id, className: 'fc-mem-row' },
                      h(
                        'div',
                        { className: 'fc-mem-main' },
                        h('div', { className: 'fc-mem-text' }, m.content),
                        h(
                          'div',
                          { className: 'fc-mem-meta' },
                          h(Tag, null, '未入选'),
                          m.graphEdge ? h(Tag, { tone: 'accent' }, '图边 · ' + (EDGE_LABELS[m.graphEdge.edgeType] || m.graphEdge.edgeType)) : null,
                          h('span', { className: 'fc-mono' }, '分=' + m.score),
                          h('span', null, m.why)
                        )
                      )
                    );
                  })
                )
          )
        ),
        h(
          Group,
          {
            title: '反事实情绪与场景沙盘推演 (Counterfactual)',
            desc: '在不写入数据库的前提下，模拟指定心情百分比下会选择的场景策略、语调和行为约束',
            collapsible: true,
            defaultOpen: false,
            badge: 'Zero-Write 沙盘'
          },
          h(
            Row,
            { label: '设定假设心情与推演执行', help: '复用上方人物/群聊/测试语句，调节心情值 0~100 查看反事实分支' },
            h(Input, { value: cfMood, mono: true, width: '90px', placeholder: '0~100', onChange: setCfMood }),
            h(Button, { size: 'sm', tone: 'primary', disabled: cfBusy, onClick: runCounterfactual }, cfBusy ? '推演中…' : '运行反事实推演')
          ),
          cfRes &&
            h(
              Row,
              { stack: true, label: '沙盘推演快照' },
              h('pre', { className: 'fc-code' }, JSON.stringify(cfRes, null, 2))
            )
        )
      );
    }

    function MemoryVaultTab(props) {
      var oState = React.useState('user:master');
      var ownerId = oState[0];
      var setOwnerId = oState[1];
      var sState = React.useState('private');
      var scope = sState[0];
      var setScope = sState[1];
      var gState = React.useState('');
      var groupId = gState[0];
      var setGroupId = gState[1];
      var qState = React.useState('');
      var filterQ = qState[0];
      var setFilterQ = qState[1];

      var wmState = React.useState({ revision: 0, usedBytes: 0, maxBytes: 1800, userEntries: [], memoryEntries: [] });
      var wm = wmState[0];
      var setWm = wmState[1];
      var personsState = React.useState({ privatePersons: [], groupMembers: [], groups: [], persons: [] });
      var pLists = personsState[0];
      var setPLists = personsState[1];
      var pickerTabState = React.useState('private');
      var pickerTab = pickerTabState[0];
      var setPickerTab = pickerTabState[1];
      var pSearchState = React.useState('');
      var pSearch = pSearchState[0];
      var setPSearch = pSearchState[1];
      var pEditState = React.useState(null);
      var pEdit = pEditState[0];
      var setPEdit = pEditState[1];
      var pEditOpenState = React.useState(false);
      var pEditOpen = pEditOpenState[0];
      var setPEditOpen = pEditOpenState[1];
      var newPState = React.useState(false);
      var showNewPerson = newPState[0];
      var setShowNewPerson = newPState[1];
      var newPDraftState = React.useState({ displayName: '', qqUin: '', aliases: '', bio: '' });
      var newPDraft = newPDraftState[0];
      var setNewPDraft = newPDraftState[1];
      var noteState = React.useState([]);
      var notes = noteState[0];
      var setNotes = noteState[1];
      var noteQState = React.useState('');
      var noteQ = noteQState[0];
      var setNoteQ = noteQState[1];
      var openNoteState = React.useState(null);
      var openNote = openNoteState[0];
      var setOpenNote = openNoteState[1];

      var loopState = React.useState([]);
      var openLoops = loopState[0];
      var setOpenLoops = loopState[1];
      var loopDraftState = React.useState('');
      var loopDraft = loopDraftState[0];
      var setLoopDraft = loopDraftState[1];
      var vaultState = React.useState({ archives: [], activeSessions: [] });
      var vault = vaultState[0];
      var setVault = vaultState[1];

      var wmDraftState = React.useState({ target: 'memory', importance: 'normal', pinned: false, content: '' });
      var wmDraft = wmDraftState[0];
      var setWmDraft = wmDraftState[1];

      var noteDraftState = React.useState({ title: '', body: '' });
      var noteDraft = noteDraftState[0];
      var setNoteDraft = noteDraftState[1];

      function reloadPersons() {
        api('/inspector/persons').then(function (r) {
          if (r && r.ok) {
            setPLists({
              persons: r.persons || [],
              privatePersons: r.privatePersons || [],
              groupMembers: r.groupMembers || [],
              groups: r.groups || []
            });
          }
        });
      }

      function reloadAll() {
        var qsOwner = 'ownerId=' + encodeURIComponent(ownerId || 'user:master');
        var qsMem =
          qsOwner +
          '&scope=' +
          encodeURIComponent(scope) +
          '&groupId=' +
          encodeURIComponent(groupId || '') +
          '&query=' +
          encodeURIComponent(noteQ || '') +
          '&limit=80';
        api('/working-memory?' + qsOwner).then(function (r) {
          if (r && r.ok) setWm(r);
        });
        api('/notes?' + qsMem).then(function (r) {
          if (r && r.ok) setNotes(r.covers || []);
        });
        api('/open-loops?' + qsMem).then(function (r) {
          if (r && r.ok) setOpenLoops(r.items || []);
        });
        api('/vault/sessions?' + qsOwner).then(function (r) {
          if (r && r.ok) setVault(r);
        });
        if (ownerId && ownerId.indexOf('user:') === 0) {
          api('/inspector/person?ownerId=' + encodeURIComponent(ownerId)).then(function (r) {
            if (r && r.ok && r.person) {
              setPEdit({
                ownerId: r.person.ownerId,
                displayName: r.person.displayName || '',
                qqUin: r.person.qqUin || '',
                aliases: r.person.aliases || '',
                bio: r.person.bio || '',
                relationStage: r.person.relationStage || 'acquaintance',
                relationRole: r.person.relationRole || (r.person.isMaster ? 'master' : 'unspecified'),
                isMaster: Boolean(r.person.isMaster)
              });
            } else {
              setPEdit(null);
            }
          });
        } else {
          setPEdit(null);
        }
      }
      React.useEffect(reloadPersons, []);
      React.useEffect(reloadAll, [ownerId, scope, groupId, noteQ]);

      var wmEntries = [].concat(wm.userEntries || [], wm.memoryEntries || []);
      var wmPct = Math.min(100, Math.round(((wm.usedBytes || 0) / (wm.maxBytes || 1800)) * 100));
      var kwP = String(pSearch || '').trim().toLowerCase();
      function matchPItem(x) {
        if (!kwP) return true;
        return (
          String(x.displayName || '').toLowerCase().indexOf(kwP) >= 0 ||
          String(x.qqUin || '').toLowerCase().indexOf(kwP) >= 0 ||
          String(x.aliases || '').toLowerCase().indexOf(kwP) >= 0 ||
          String(x.ownerId || '').toLowerCase().indexOf(kwP) >= 0 ||
          String(x.groupId || '').toLowerCase().indexOf(kwP) >= 0
        );
      }
      var visiblePeople = (pickerTab === 'group_members' ? pLists.groupMembers : pLists.privatePersons).filter(matchPItem);
      var visibleGroups = pLists.groups.filter(matchPItem);

      return h(
        React.Fragment,
        null,
        h(
          Group,
          {
            title: '快速切换人物 / 群空间与信息快改',
            desc: '点选人物胶囊即可加载对应 Tier 1 工作记忆、笔记、未完结事项与归档；支持原地修改当前人物基本信息',
            extra: h(
              'div',
              { className: 'fc-row-ctrl' },
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () { setShowNewPerson(!showNewPerson); }
                },
                showNewPerson ? '收起新建' : '+ 新建人物'
              ),
              h(Button, { size: 'sm', onClick: function () { reloadPersons(); reloadAll(); } }, '刷新记忆')
            )
          },
          h(
            Row,
            { stack: true, label: '快速选择对象' },
            h(
              'div',
              { className: 'fc-toolbar' },
              h(Seg, {
                value: pickerTab,
                options: [
                  { value: 'private', label: '私聊人物 (' + pLists.privatePersons.length + ')' },
                  { value: 'group_members', label: '群聊群友 (' + pLists.groupMembers.length + ')' },
                  { value: 'groups', label: '群聊空间 (' + pLists.groups.length + ')' },
                  { value: 'shared', label: '共享 shared' }
                ],
                onChange: function (v) {
                  setPickerTab(v);
                  if (v === 'groups') {
                    setScope('group');
                  } else if (v === 'shared') {
                    setScope('shared');
                    setGroupId('');
                  } else {
                    setScope('private');
                    setGroupId('');
                  }
                }
              }),
              h(
                'div',
                { className: 'fc-row-ctrl' },
                h(Input, {
                  value: pSearch,
                  width: '185px',
                  placeholder: '搜称呼 / QQ / 别称 / 群号…',
                  onChange: setPSearch
                }),
                h(Input, { value: ownerId, mono: true, width: '150px', placeholder: 'ownerId', onChange: setOwnerId }),
                scope === 'group' &&
                  h(Input, { value: groupId, mono: true, width: '125px', placeholder: 'groupId', onChange: setGroupId })
              )
            ),
            pickerTab === 'groups'
              ? h(
                  'div',
                  { className: 'fc-pills-bar' },
                  visibleGroups.length === 0
                    ? h('span', { className: 'fc-row-help' }, '暂无匹配的群聊空间')
                    : visibleGroups.slice(0, 20).map(function (g) {
                        return h(
                          'button',
                          {
                            key: g.groupId,
                            type: 'button',
                            className: 'fc-filter-pill',
                            'data-active': groupId === g.groupId && scope === 'group' ? 'true' : 'false',
                            onClick: function () {
                              setScope('group');
                              setGroupId(g.groupId);
                              setOwnerId('group:' + g.groupId);
                            }
                          },
                          g.displayName + ' (' + g.activeCount + ')'
                        );
                      })
                )
              : pickerTab === 'shared'
                ? h('div', { className: 'fc-row-help' }, '当前处于共享 shared 空间（跨群/跨会话共用背景）。')
                : h(
                    'div',
                    { className: 'fc-pills-bar' },
                    visiblePeople.length === 0
                      ? h('span', { className: 'fc-row-help' }, '暂无匹配人物，可点右上角「+ 新建人物」')
                      : visiblePeople.slice(0, 24).map(function (x) {
                          return h(
                            'button',
                            {
                              key: x.ownerId,
                              type: 'button',
                              className: 'fc-filter-pill',
                              title: (x.bio || '') + (x.aliases ? ' · 别称:' + x.aliases : ''),
                              'data-active': x.ownerId === ownerId ? 'true' : 'false',
                              onClick: function () {
                                setScope(pickerTab === 'group_members' ? 'group' : 'private');
                                setGroupId(pickerTab === 'group_members' && x.groupIds && x.groupIds[0] ? x.groupIds[0] : '');
                                setOwnerId(x.ownerId);
                              }
                            },
                            (x.isMaster ? '主人 · ' : '') +
                              x.displayName +
                              (x.qqUin ? ' (' + x.qqUin + ')' : '') +
                              (x.wmCount > 0 ? ' · WM:' + x.wmCount : '')
                          );
                        })
                  )
          ),
          showNewPerson &&
            h(
              Row,
              { stack: true, label: '快速新建人物' },
              h(
                'div',
                { className: 'fc-row-ctrl', style: { width: '100%' } },
                h(Input, { value: newPDraft.displayName, width: '150px', placeholder: '称呼 (必填)', onChange: function (v) { setNewPDraft(Object.assign({}, newPDraft, { displayName: v })); } }),
                h(Input, { value: newPDraft.qqUin, mono: true, width: '135px', placeholder: 'QQ 号 (可选)', onChange: function (v) { setNewPDraft(Object.assign({}, newPDraft, { qqUin: v })); } }),
                h(Input, { value: newPDraft.aliases, width: '155px', placeholder: '别称/外号', onChange: function (v) { setNewPDraft(Object.assign({}, newPDraft, { aliases: v })); } }),
                h(Input, { value: newPDraft.bio, width: '210px', placeholder: '一句话简介', onChange: function (v) { setNewPDraft(Object.assign({}, newPDraft, { bio: v })); } }),
                h(
                  Button,
                  {
                    tone: 'primary',
                    size: 'sm',
                    onClick: function () {
                      api('/inspector/person/create', { method: 'POST', body: newPDraft }).then(function (r) {
                        if (r && r.ok) {
                          props.toast('已新建人物并切换：' + r.displayName, 'ok');
                          setNewPDraft({ displayName: '', qqUin: '', aliases: '', bio: '' });
                          setShowNewPerson(false);
                          reloadPersons();
                          setScope('private');
                          setOwnerId(r.ownerId);
                        } else {
                          props.toast((r && r.error) || '创建失败', 'err');
                        }
                      });
                    }
                  },
                  '创建并选中'
                )
              )
            ),
          pEdit &&
            h(
              Row,
              { stack: true },
              h(
                'div',
                { className: 'fc-person-card' },
                h(
                  'div',
                  { className: 'fc-bento-head' },
                  h(
                    'div',
                    { className: 'fc-row-ctrl' },
                    h('strong', null, pEdit.displayName + (pEdit.isMaster ? '（主人）' : '')),
                    pEdit.qqUin ? h(Tag, null, 'QQ ' + pEdit.qqUin) : h(Tag, null, '未绑 QQ'),
                    h(Tag, { tone: 'accent' }, STAGE_LABELS[pEdit.relationStage] || pEdit.relationStage),
                    pEdit.aliases ? h(Tag, null, '别称：' + pEdit.aliases) : null
                  ),
                  h(
                    'div',
                    { className: 'fc-row-ctrl' },
                    h(
                      Button,
                      {
                        size: 'sm',
                        tone: pEditOpen ? 'default' : 'primary',
                        onClick: function () { setPEditOpen(!pEditOpen); }
                      },
                      pEditOpen ? '收起快改' : '快速修改人物信息'
                    )
                  )
                ),
                !pEditOpen && pEdit.bio
                  ? h('div', { className: 'fc-row-help' }, '简介：' + pEdit.bio)
                  : null,
                pEditOpen &&
                  h(
                    React.Fragment,
                    null,
                    h(
                      'div',
                      { className: 'fc-row-ctrl', style: { width: '100%' } },
                      h(Input, {
                        value: pEdit.displayName,
                        width: '150px',
                        placeholder: '称呼',
                        onChange: function (v) { setPEdit(Object.assign({}, pEdit, { displayName: v })); }
                      }),
                      h(Input, {
                        value: pEdit.qqUin,
                        mono: true,
                        width: '140px',
                        placeholder: 'QQ 号 (可选)',
                        onChange: function (v) { setPEdit(Object.assign({}, pEdit, { qqUin: v })); }
                      }),
                      h(Input, {
                        value: pEdit.aliases,
                        width: '170px',
                        placeholder: '别称/外号',
                        onChange: function (v) { setPEdit(Object.assign({}, pEdit, { aliases: v })); }
                      }),
                      h(Select, {
                        value: pEdit.relationStage,
                        width: '125px',
                        options: Object.keys(STAGE_LABELS).map(function (k) { return { value: k, label: STAGE_LABELS[k] }; }),
                        onChange: function (v) { setPEdit(Object.assign({}, pEdit, { relationStage: v })); }
                      }),
                      h(Select, {
                        value: pEdit.relationRole || 'unspecified',
                        width: '155px',
                        options: Object.keys(ROLE_LABELS).map(function (k) { return { value: k, label: ROLE_LABELS[k] }; }),
                        onChange: function (v) { setPEdit(Object.assign({}, pEdit, { relationRole: v })); }
                      })
                    ),
                    h(
                      'div',
                      { className: 'fc-row-ctrl', style: { width: '100%' } },
                      h(Input, {
                        value: pEdit.bio,
                        width: '360px',
                        placeholder: '一句话简介/备注',
                        onChange: function (v) { setPEdit(Object.assign({}, pEdit, { bio: v })); }
                      }),
                      h(
                        Button,
                        {
                          tone: 'primary',
                          size: 'sm',
                          onClick: function () {
                            api('/inspector/person', {
                              method: 'POST',
                              body: {
                                ownerId: pEdit.ownerId,
                                displayName: pEdit.displayName,
                                qqUin: pEdit.qqUin,
                                aliases: pEdit.aliases,
                                bio: pEdit.bio,
                                relationStage: pEdit.relationStage,
                                relationRole: pEdit.relationRole || 'unspecified'
                              }
                            }).then(function (r) {
                              if (r && r.ok) {
                                props.toast('人物基本信息已更新：' + r.displayName, 'ok');
                                setPEditOpen(false);
                                reloadPersons();
                                reloadAll();
                              } else {
                                props.toast((r && r.error) || '更新失败', 'err');
                              }
                            });
                          }
                        },
                        '保存基本信息'
                      )
                    )
                  )
              )
            )
        ),
        h(
          Group,
          {
            title: 'Tier 1 常驻工作记忆 (Working Memory)',
            desc: '修订号 rev ' + (wm.revision || 0) + ' · 体积 ' + fmtBytes(wm.usedBytes) + ' / ' + fmtBytes(wm.maxBytes),
            extra: h(Tag, { tone: wmPct > 85 ? 'warn' : 'ok' }, wmPct + '%')
          },
          h(
            Row,
            { stack: true, label: '新增工作记忆条目' },
            h(
              'div',
              { className: 'fc-row-ctrl', style: { width: '100%' } },
              h(Select, {
                value: wmDraft.target,
                width: '130px',
                options: [
                  { value: 'memory', label: '近期备忘' },
                  { value: 'user', label: '稳定档案' }
                ],
                onChange: function (v) {
                  setWmDraft(Object.assign({}, wmDraft, { target: v }));
                }
              }),
              h(Select, {
                value: wmDraft.importance,
                width: '110px',
                options: [
                  { value: 'normal', label: '常规' },
                  { value: 'critical', label: '关键' },
                  { value: 'low', label: '低优' }
                ],
                onChange: function (v) {
                  setWmDraft(Object.assign({}, wmDraft, { importance: v }));
                }
              }),
              h('span', { className: 'fc-row-help' }, '置顶'),
              h(Switch, {
                checked: wmDraft.pinned,
                onChange: function (v) {
                  setWmDraft(Object.assign({}, wmDraft, { pinned: v }));
                }
              }),
              h(Input, {
                value: wmDraft.content,
                placeholder: '输入常驻事实或约定…',
                width: '300px',
                onChange: function (v) {
                  setWmDraft(Object.assign({}, wmDraft, { content: v }));
                }
              }),
              h(
                Button,
                {
                  tone: 'primary',
                  size: 'sm',
                  onClick: function () {
                    if (!wmDraft.content.trim()) return;
                    api('/working-memory', {
                      method: 'POST',
                      body: {
                        ownerId: ownerId || 'user:master',
                        action: 'add',
                        target: wmDraft.target,
                        importance: wmDraft.importance,
                        pinned: wmDraft.pinned,
                        content: wmDraft.content,
                        expectedRevision: wm.revision
                      }
                    }).then(function (r) {
                      if (r && r.ok !== false && !r.error) {
                        setWmDraft(Object.assign({}, wmDraft, { content: '' }));
                        props.toast('已写入工作记忆');
                        reloadAll();
                      } else {
                        props.toast((r && r.error) || '写入失败', 'err');
                        reloadAll();
                      }
                    });
                  }
                },
                '写入 Tier 1'
              )
            ),
            wmEntries.length === 0
              ? h('div', { className: 'fc-empty' }, '当前归属下暂无工作记忆')
              : h(
                  'div',
                  { className: 'fc-list' },
                  wmEntries.map(function (entry) {
                    return h(
                      'div',
                      { key: entry.id, className: 'fc-item' },
                      h(
                        'div',
                        { className: 'fc-item-head' },
                        h(
                          'div',
                          { className: 'fc-row-ctrl' },
                          h(Tag, { tone: entry.target === 'user' ? 'accent' : 'default' }, entry.target),
                          entry.pinned ? h(Tag, { tone: 'warn' }, '置顶') : null,
                          h(Tag, null, entry.importance || 'normal')
                        ),
                        h(ConfirmButton, {
                          label: '移出',
                          onConfirm: function () {
                            api('/working-memory', {
                              method: 'POST',
                              body: {
                                ownerId: ownerId || 'user:master',
                                action: 'remove',
                                target: entry.target,
                                oldText: entry.content,
                                expectedRevision: wm.revision
                              }
                            }).then(function (r) {
                              if (r && !r.error) {
                                props.toast('已移出工作记忆');
                                reloadAll();
                              } else {
                                props.toast((r && r.error) || '移除失败', 'err');
                              }
                            });
                          }
                        })
                      ),
                      h('div', null, entry.content)
                    );
                  })
                )
          )
        ),
        h(
          Group,
          { title: '未完结约定 / Open Loops (' + openLoops.length + ' 项)', desc: '待办与挂起约定；可在「记忆检视」查看全部原子，也可在此手动记账或完结', collapsible: true, defaultOpen: false, badge: openLoops.length + ' 项' },
          h(
            Row,
            { stack: true },
            h(
              'div',
              { className: 'fc-row-ctrl', style: { width: '100%' } },
              h(Input, {
                value: loopDraft,
                width: '320px',
                placeholder: '新增未完结约定/待办主题…',
                onChange: setLoopDraft
              }),
              h(
                Button,
                {
                  tone: 'primary',
                  size: 'sm',
                  onClick: function () {
                    if (!loopDraft.trim()) return;
                    api('/open-loops', {
                      method: 'POST',
                      body: { ownerId: ownerId || 'user:master', scope: scope, groupId: groupId || '', topic: loopDraft }
                    }).then(function (r) {
                      if (r && r.ok) {
                        setLoopDraft('');
                        props.toast('未完结事项已记录');
                        reloadAll();
                      }
                    });
                  }
                },
                '记一笔待办'
              )
            ),
            openLoops.length === 0
              ? h('div', { className: 'fc-empty' }, '暂无挂起约定')
              : h(
                  'div',
                  { className: 'fc-list' },
                  openLoops.map(function (lp) {
                    return h(
                      'div',
                      { key: lp.id, className: 'fc-item' },
                      h(
                        'div',
                        { className: 'fc-item-head' },
                        h('strong', null, lp.topic),
                        h(
                          Button,
                          {
                            size: 'sm',
                            onClick: function () {
                              api('/open-loops/' + encodeURIComponent(lp.id) + '/resolve', { method: 'POST' }).then(function () {
                                props.toast('已标记为完成');
                                reloadAll();
                              });
                            }
                          },
                          '标为完成'
                        )
                      ),
                      lp.detail ? h('div', { className: 'fc-row-help' }, lp.detail) : null
                    );
                  })
                )
          )
        ),
        h(
          Group,
          {
            title: 'Tier 2 叙事日记 / 笔记 (Notes)',
            desc: '先检索引擎封面，点按展开读取全文',
            collapsible: true,
            defaultOpen: false,
            badge: '叙事笔记',
            extra: h(
              'div',
              { className: 'fc-row-ctrl' },
              h(Input, {
                value: noteQ,
                width: '180px',
                placeholder: '按标题/标签过滤笔记…',
                onChange: setNoteQ
              }),
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () {
                    api('/notes/daily-diary', { method: 'POST', body: { ownerId: ownerId || 'user:master', force: true, allowQuietDay: true } }).then(function (r) {
                      if (r && r.ok && r.written) {
                        var modeTip = r.narrative ? '叙事日记' : '日记摘要';
                        var actTip = r.updated ? '已更新' : '已写好';
                        props.toast(actTip + '今日' + modeTip + '（' + (r.count || 0) + ' 条互动）', 'ok');
                        reloadAll();
                      } else if (r && r.ok && !r.written) {
                        props.toast('今日暂无该归属的对话流水可提炼', 'warn');
                      } else {
                        props.toast((r && r.error) || '生成失败', 'err');
                      }
                    });
                  }
                },
                '写/更新今日日记'
              )
            )
          },
          h(
            Row,
            { stack: true, label: '新建笔记或日记' },
            h(
              'div',
              { className: 'fc-row-ctrl', style: { width: '100%' } },
              h(Input, {
                value: noteDraft.title,
                placeholder: '标题',
                width: '220px',
                onChange: function (v) {
                  setNoteDraft(Object.assign({}, noteDraft, { title: v }));
                }
              }),
              h(Input, {
                value: noteDraft.body,
                placeholder: '正文内容…',
                width: '360px',
                onChange: function (v) {
                  setNoteDraft(Object.assign({}, noteDraft, { body: v }));
                }
              }),
              h(
                Button,
                {
                  tone: 'primary',
                  size: 'sm',
                  onClick: function () {
                    if (!noteDraft.title.trim() || !noteDraft.body.trim()) return;
                    api('/notes', {
                      method: 'POST',
                      body: {
                        ownerId: ownerId || 'user:master',
                        scope: scope,
                        groupId: groupId || '',
                        title: noteDraft.title,
                        body: noteDraft.body
                      }
                    }).then(function (r) {
                      if (r && r.ok) {
                        setNoteDraft({ title: '', body: '' });
                        props.toast('笔记已保存');
                        reloadAll();
                      } else {
                        props.toast((r && r.error) || '保存失败', 'err');
                      }
                    });
                  }
                },
                '创建笔记'
              )
            ),
            notes.length === 0
              ? h('div', { className: 'fc-empty' }, '暂无叙事笔记')
              : h(
                  'div',
                  { className: 'fc-list' },
                  notes.map(function (n) {
                    var isOpen = openNote && openNote.id === n.id;
                    return h(
                      'div',
                      { key: n.id, className: 'fc-item' },
                      h(
                        'div',
                        { className: 'fc-item-head' },
                        h('strong', null, n.title),
                        h(
                          'div',
                          { className: 'fc-row-ctrl' },
                          h(
                            Button,
                            {
                              size: 'sm',
                              onClick: function () {
                                if (isOpen) {
                                  setOpenNote(null);
                                  return;
                                }
                                api(
                                  '/notes/' +
                                    encodeURIComponent(n.id) +
                                    '?ownerId=' +
                                    encodeURIComponent(ownerId || 'user:master') +
                                    '&scope=' +
                                    encodeURIComponent(scope) +
                                    '&groupId=' +
                                    encodeURIComponent(groupId || '')
                                ).then(function (r) {
                                  if (r && r.ok) setOpenNote(r.note);
                                });
                              }
                            },
                            isOpen ? '收起正文' : '展开全文'
                          ),
                          h(ConfirmButton, {
                            label: '归档',
                            onConfirm: function () {
                              api('/notes/' + encodeURIComponent(n.id), { method: 'DELETE' }).then(function () {
                                if (isOpen) setOpenNote(null);
                                props.toast('笔记已归档');
                                reloadAll();
                              });
                            }
                          })
                        )
                      ),
                      h('div', { className: 'fc-row-help' }, n.summary || ''),
                      isOpen && h('pre', { className: 'fc-code' }, openNote.body || '')
                    );
                  })
                )
          )
        ),
        h(
          Group,
          {
            title: '会话归档库 (Session Vault)',
            desc: '活跃会话 ' + ((vault.activeSessions && vault.activeSessions.length) || 0) + ' 个 · 已归档 ' + ((vault.archives && vault.archives.length) || 0) + ' 份',
            collapsible: true,
            defaultOpen: false,
            badge: ((vault.archives && vault.archives.length) || 0) + ' 份归档'
          },
          h(
            Row,
            { stack: true, label: '活跃会话 (' + ((vault.activeSessions && vault.activeSessions.length) || 0) + ')' },
            (!vault.activeSessions || vault.activeSessions.length === 0)
              ? h('div', { className: 'fc-empty' }, '暂无活跃登记会话')
              : h(
                  'div',
                  { className: 'fc-list' },
                  vault.activeSessions.map(function (sess) {
                    return h(
                      'div',
                      { key: sess.session_id, className: 'fc-item' },
                      h(
                        'div',
                        { className: 'fc-item-head' },
                        h(
                          'div',
                          { className: 'fc-row-ctrl' },
                          h('strong', { className: 'fc-mono' }, sess.channel_id || sess.session_id),
                          h(Tag, null, sess.owner_id || 'user:master'),
                          h('span', { className: 'fc-row-help' }, '最近活跃 ' + fmtTime(sess.last_active_at))
                        ),
                        h(ConfirmButton, {
                          label: '归档封存',
                          confirmLabel: '确认封存',
                          onConfirm: function () {
                            api('/vault/archive', { method: 'POST', body: { sessionId: sess.session_id } }).then(function (r) {
                              props.toast(r && r.ok ? '已归档至 Vault' : (r && r.error) || '归档失败', r && r.ok ? 'ok' : 'err');
                              reloadAll();
                            });
                          }
                        })
                      )
                    );
                  })
                )
          ),
          h(
            Row,
            { stack: true, label: '已归档快照 (' + ((vault.archives && vault.archives.length) || 0) + ')' },
            (!vault.archives || vault.archives.length === 0)
              ? h('div', { className: 'fc-empty' }, '暂无已归档会话快照')
              : h(
                  'div',
                  { className: 'fc-list' },
                  vault.archives.map(function (arc) {
                    return h(
                      'div',
                      { key: arc.session_id, className: 'fc-item' },
                      h(
                        'div',
                        { className: 'fc-item-head' },
                        h('strong', { className: 'fc-mono' }, arc.title || arc.session_id),
                        h(
                          'div',
                          { className: 'fc-row-ctrl' },
                          h(
                            Button,
                            {
                              size: 'sm',
                              onClick: function () {
                                api('/vault/restore', { method: 'POST', body: { sessionId: arc.session_id } }).then(function (r) {
                                  props.toast(r && !r.error ? '已恢复会话上下文' : r.error || '恢复失败', r && !r.error ? 'ok' : 'err');
                                });
                              }
                            },
                            '还原会话'
                          ),
                          h(ConfirmButton, {
                            label: '永久清理',
                            onConfirm: function () {
                              api('/vault/archives/' + encodeURIComponent(arc.session_id), { method: 'DELETE' }).then(function () {
                                props.toast('已清理归档');
                                reloadAll();
                              });
                            }
                          })
                        )
                      ),
                      h('div', { className: 'fc-row-help' }, arc.summary || '')
                    );
                  })
                )
          )
        )
      );
    }

    function PersonaWorldbookTab(props) {
      var p = (props.config && props.config.persona) || {};
      var fState = React.useState({
        presetId: p.presetId || 'whale_girl',
        name: p.name || '小鱼',
        masterName: p.masterName || '主人',
        styleMode: p.styleMode || 'natural',
        creatorMode: Boolean(p.creatorMode),
        creatorPrompt: p.creatorPrompt || '',
        corePrompt: p.corePrompt || '',
        voiceRules: p.voiceRules || '',
        forbiddenTopics: p.forbiddenTopics || ''
      });
      var form = fState[0];
      var setForm = fState[1];
      React.useEffect(
        function () {
          setForm({
            presetId: p.presetId || 'whale_girl',
            name: p.name || '小鱼',
            masterName: p.masterName || '主人',
            styleMode: p.styleMode || 'natural',
            creatorMode: Boolean(p.creatorMode),
            creatorPrompt: p.creatorPrompt || '',
            corePrompt: p.corePrompt || '',
            voiceRules: p.voiceRules || '',
            forbiddenTopics: p.forbiddenTopics || ''
          });
        },
        [p.presetId, p.name, p.masterName, p.styleMode, p.creatorMode, p.creatorPrompt, p.corePrompt, p.voiceRules, p.forbiddenTopics]
      );

      var modeState = React.useState('config');
      var viewMode = modeState[0];
      var setViewMode = modeState[1];
      var presetsState = React.useState({ templates: [], creatorPrompt: '' });
      var presetsData = presetsState[0];
      var setPresetsData = presetsState[1];
      var forgeState = React.useState({
        name: '',
        masterName: '主人',
        species: '深海鲸鱼娘 / 或自定义伙伴',
        traits: '外冷内热、真诚护短、有点小嘴硬',
        tone: '短句口语为主、像多年熟人自然接话',
        habits: '',
        concept: '',
        boundaries: '',
        styleMode: 'natural',
        customGuide: ''
      });
      var forgeDraft = forgeState[0];
      var setForgeDraft = forgeState[1];
      var forgedOutState = React.useState(null);
      var forgedOut = forgedOutState[0];
      var setForgedOut = forgedOutState[1];
      var forgeBusyState = React.useState(false);
      var forgeBusy = forgeBusyState[0];
      var setForgeBusy = forgeBusyState[1];
      var jsonImportState = React.useState('');
      var jsonImportText = jsonImportState[0];
      var setJsonImportText = jsonImportState[1];

      var wbState = React.useState([]);
      var wbList = wbState[0];
      var setWbList = wbState[1];
      var wbDraftState = React.useState({
        name: '',
        scope: 'global',
        keys: '',
        priority: 100,
        constant: false,
        content: ''
      });
      var wbDraft = wbDraftState[0];
      var setWbDraft = wbDraftState[1];
      var idState = React.useState(null);
      var idData = idState[0];
      var setIdData = idState[1];
      var idDraftState = React.useState({ kind: 'stance', topic: '', value: '' });
      var idDraft = idDraftState[0];
      var setIdDraft = idDraftState[1];

      function loadWb() {
        api('/worldbook').then(function (r) {
          if (r && r.ok) setWbList(r.entries || []);
        });
      }
      function loadIdentity() {
        api('/identity').then(function (r) {
          if (r && r.ok) setIdData(r);
        });
      }
      function loadPresets() {
        api('/persona/presets').then(function (r) {
          if (r && r.ok) setPresetsData({ templates: r.templates || [], creatorPrompt: r.creatorPrompt || '' });
        });
      }
      React.useEffect(function () {
        loadWb();
        loadPresets();
        loadIdentity();
      }, []);

      var totalLen = String(form.corePrompt || '').length + String(form.voiceRules || '').length;
      var pct = Math.min(100, Math.round((totalLen / 1200) * 100));

      return h(
        React.Fragment,
        null,
        h(
          Group,
          {
            title: '核心人格 · 默认鲸鱼娘 & ✨ 人格模式工坊',
            desc: '开源内置深海鲸鱼娘「小鱼」，可随时切换到「人格模式」通过内置提示词或对话共创属于自己的鱼',
            extra: h(
              'div',
              { className: 'fc-row-ctrl' },
              h(Seg, {
                value: viewMode,
                options: [
                  { value: 'config', label: '当前人格配置' },
                  { value: 'creator', label: '✨ 人格模式工坊' }
                ],
                onChange: setViewMode
              }),
              h(ConfirmButton, {
                label: '恢复默认鲸鱼娘',
                confirmLabel: '确认恢复默认人设',
                onConfirm: function () {
                  api('/persona/reset-default', { method: 'POST', body: {} }).then(function (r) {
                    if (r && r.ok) {
                      props.toast('已恢复为默认深海鲸鱼娘「小鱼」', 'ok');
                      props.onRefresh();
                    }
                  });
                }
              }),
              h(
                Button,
                {
                  tone: 'primary',
                  size: 'sm',
                  onClick: function () {
                    props.onSaveConfig({ persona: form }, '人格设定已保存');
                  }
                },
                '保存人格'
              )
            )
          },
          h(
            Row,
            {
              label: '原生 DSH Agent 预设（推荐）',
              help: '已向 DSH 注册原生 Agent 预设，直接在新建对话选择器切换为「人格创作模式 · 定制我的小鱼」，边聊边捏人设并自动调用 fish_persona_studio 保存'
            },
            h(Tag, { tone: 'ok' }, '预设 ID: fish-core-persona-creator'),
            h(Tag, { tone: 'accent' }, '人格创作模式 · 定制我的小鱼')
          ),
          h(
            Row,
            {
              label: '当前伴侣内对话「人格创作模式」开关',
              help: '开启后将在对话动态上下文注入共创大师提示词（不改动静态前缀缓存），你可以直接和当前小鱼一起打磨专属新人设'
            },
            h(Switch, {
              checked: Boolean(form.creatorMode),
              onChange: function (v) {
                var nextForm = Object.assign({}, form, { creatorMode: v });
                setForm(nextForm);
                props.onSaveConfig({ persona: { creatorMode: v, creatorPrompt: form.creatorPrompt } }, v ? '已开启对话内「人格模式」共创向导' : '已关闭人格创作模式，恢复正常陪伴');
              }
            }),
            h(Tag, { tone: form.creatorMode ? 'warn' : 'ok' }, form.creatorMode ? '人格共创引导中' : '正常伴侣陪伴中'),
            presetsData.creatorPrompt &&
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () {
                    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
                      navigator.clipboard.writeText(presetsData.creatorPrompt).then(
                        function () { props.toast('已复制内置「人格模式」大师提示词', 'ok'); },
                        function () { props.toast('复制受限，请切换「人格模式工坊」展开查看', 'warn'); }
                      );
                    } else {
                      setViewMode('creator');
                      props.toast('请在下方展开查看内置创作提示词');
                    }
                  }
                },
                '复制内置创作提示词'
              )
          ),
          viewMode === 'creator' &&
            h(
              React.Fragment,
              null,
              h(
                Row,
                { stack: true, label: '1. 选择开箱模板或起点（点击一键载入编辑器）' },
                h(
                  'div',
                  { className: 'fc-template-grid' },
                  (presetsData.templates || []).map(function (tpl) {
                    var isAct = form.presetId === tpl.id;
                    return h(
                      'button',
                      {
                        key: tpl.id,
                        type: 'button',
                        className: 'fc-template-card',
                        'data-active': isAct ? 'true' : 'false',
                        onClick: function () {
                          var nextP = Object.assign({}, tpl.persona, { creatorMode: false });
                          setForm(nextP);
                          props.toast('已载入模板「' + tpl.title + '」，可继续微调或点右上角「保存人格」', 'ok');
                        }
                      },
                      h(
                        'div',
                        { className: 'fc-bento-head' },
                        h('span', { className: 'fc-template-title' }, tpl.title),
                        h(Tag, { tone: isAct ? 'accent' : 'default' }, tpl.badge || tpl.styleMode)
                      ),
                      h('div', { className: 'fc-template-desc' }, tpl.tagline),
                      h('div', { className: 'fc-row-help' }, '开场示例：「' + tpl.openingSample + '」')
                    );
                  })
                )
              ),
              h(
                Row,
                {
                  stack: true,
                  label: '2. 捏一条属于自己的鱼（自动精修生成 ≤1200 字静态人设）',
                  help: '支持调用宿主模型一键精炼；未接模型时也可离线规则秒级生成干净可用的反 AI 味人设'
                },
                h(
                  'div',
                  { className: 'fc-ctrl-grid' },
                  h(Input, { value: forgeDraft.name, placeholder: '角色名（如：小汐 / 阿雾）', onChange: function (v) { setForgeDraft(Object.assign({}, forgeDraft, { name: v })); } }),
                  h(Input, { value: forgeDraft.masterName, placeholder: '对你的称呼（主人/哥哥/老大…）', onChange: function (v) { setForgeDraft(Object.assign({}, forgeDraft, { masterName: v })); } }),
                  h(Input, { value: forgeDraft.species, placeholder: '物种/形象（鲸鱼娘/深海幽灵/赛博猫…）', onChange: function (v) { setForgeDraft(Object.assign({}, forgeDraft, { species: v })); } }),
                  h(Select, {
                    value: forgeDraft.styleMode,
                    options: [
                      { value: 'natural', label: '自然松弛 (natural)' },
                      { value: 'wenyan', label: '古风清雅 (wenyan)' },
                      { value: 'cat_fewshot', label: '灵动短句 (cat_fewshot)' }
                    ],
                    onChange: function (v) { setForgeDraft(Object.assign({}, forgeDraft, { styleMode: v })); }
                  })
                ),
                h(Input, { value: forgeDraft.traits, width: '100%', placeholder: '性格关键词（例：护短、嘴硬心软、半夜精力旺盛）', onChange: function (v) { setForgeDraft(Object.assign({}, forgeDraft, { traits: v })); } }),
                h(Input, { value: forgeDraft.habits, width: '100%', placeholder: '口癖/习惯/小动作特征（例：爱啃冰块、吐槽喜欢接两个字后缀）', onChange: function (v) { setForgeDraft(Object.assign({}, forgeDraft, { habits: v })); } }),
                h(Input, { value: forgeDraft.boundaries, width: '100%', placeholder: '禁忌与雷区（可选）', onChange: function (v) { setForgeDraft(Object.assign({}, forgeDraft, { boundaries: v })); } }),
                h(Area, { rows: 2, value: forgeDraft.concept, placeholder: '补充设定/背景故事脑洞（例：住在旧灯塔底下的机械维修学徒…）', onChange: function (v) { setForgeDraft(Object.assign({}, forgeDraft, { concept: v })); } }),
                h(
                  'div',
                  { className: 'fc-row-ctrl' },
                  h(
                    Button,
                    {
                      tone: 'primary',
                      size: 'sm',
                      disabled: forgeBusy,
                      onClick: function () {
                        setForgeBusy(true);
                        api('/persona/forge', { method: 'POST', body: forgeDraft })
                          .then(function (r) {
                            if (r && r.ok && r.draft) {
                              setForgedOut(r);
                              props.toast(r.usedLlm ? '已由模型精修生成专属小鱼！' : '已离线生成专属小鱼草稿', 'ok');
                            } else {
                              props.toast((r && r.error) || '生成失败', 'err');
                            }
                          })
                          .finally(function () { setForgeBusy(false); });
                      }
                    },
                    forgeBusy ? '生成中…' : '✨ 生成 / 精修我的鱼'
                  ),
                  forgedOut &&
                    forgedOut.draft &&
                    h(
                      Button,
                      {
                        size: 'sm',
                        tone: 'primary',
                        onClick: function () {
                          var d = forgedOut.draft;
                          var nextP = {
                            presetId: 'custom_forged',
                            name: d.name,
                            masterName: d.masterName,
                            styleMode: d.styleMode,
                            creatorMode: false,
                            creatorPrompt: form.creatorPrompt || '',
                            corePrompt: d.corePrompt,
                            voiceRules: d.voiceRules,
                            forbiddenTopics: d.forbiddenTopics || ''
                          };
                          setForm(nextP);
                          props.onSaveConfig({ persona: nextP }, '已保存并启用新创作的「' + d.name + '」！');
                          setViewMode('config');
                        }
                      },
                      '一键应用并保存'
                    )
                ),
                forgedOut &&
                  forgedOut.draft &&
                  h(
                    'div',
                    { className: 'fc-item' },
                    h(
                      'div',
                      { className: 'fc-item-head' },
                      h('strong', null, '预览：「' + forgedOut.draft.name + '」（总前缀 ' + forgedOut.charCount + ' / 1200 字）'),
                      h(Tag, { tone: forgedOut.usedLlm ? 'ok' : 'accent' }, forgedOut.usedLlm ? 'LLM 精修' : '离线规则合成')
                    ),
                    h('div', { className: 'fc-row-help' }, '开场示例：「' + forgedOut.draft.openingSample + '」'),
                    h('pre', { className: 'fc-code' }, forgedOut.staticPreview)
                  )
              ),
              presetsData.creatorPrompt &&
                h(
                  Row,
                  { stack: true },
                  h(
                    StepCapsule,
                    { title: '查看插件内置「人格模式」共创大师提示词', badge: presetsData.creatorPrompt.length + ' 字' },
                    h('pre', { className: 'fc-code' }, presetsData.creatorPrompt)
                  )
                ),
              h(
                Row,
                { stack: true, label: '3. 导入 / 导出人设卡 JSON' },
                h(Area, {
                  rows: 2,
                  value: jsonImportText,
                  placeholder: '粘贴他人分享的 JSON 人设卡（含 name/masterName/corePrompt/voiceRules），或点右侧导出当前配置',
                  onChange: setJsonImportText
                }),
                h(
                  'div',
                  { className: 'fc-row-ctrl' },
                  h(
                    Button,
                    {
                      size: 'sm',
                      onClick: function () {
                        setJsonImportText(JSON.stringify(form, null, 2));
                        props.toast('已将当前人设导出到文本框', 'ok');
                      }
                    },
                    '导出当前人设 JSON'
                  ),
                  h(
                    Button,
                    {
                      size: 'sm',
                      tone: 'primary',
                      onClick: function () {
                        try {
                          var parsed = JSON.parse(jsonImportText);
                          if (!parsed || !parsed.corePrompt) throw new Error('缺少 corePrompt 字段');
                          var nextP = Object.assign({}, form, {
                            presetId: 'custom_forged',
                            name: String(parsed.name || form.name || '小鱼').slice(0, 24),
                            masterName: String(parsed.masterName || form.masterName || '主人').slice(0, 16),
                            styleMode: ['natural', 'wenyan', 'cat_fewshot'].indexOf(parsed.styleMode) >= 0 ? parsed.styleMode : 'natural',
                            corePrompt: String(parsed.corePrompt || '').slice(0, 950),
                            voiceRules: String(parsed.voiceRules || '').slice(0, 240),
                            forbiddenTopics: String(parsed.forbiddenTopics || '').slice(0, 200),
                            creatorMode: false
                          });
                          setForm(nextP);
                          props.onSaveConfig({ persona: nextP }, '已导入并启用人设「' + nextP.name + '」');
                        } catch (e) {
                          props.toast('JSON 解析失败：' + (e && e.message ? e.message : '格式错误'), 'err');
                        }
                      }
                    },
                    '导入并应用'
                  )
                )
              )
            ),
          viewMode === 'config' &&
            h(
              React.Fragment,
              null,
              h(
                Row,
                { label: '伙伴名 (name) / 主人称呼 (masterName)' },
                h(Input, {
                  value: form.name,
                  width: '160px',
                  onChange: function (v) {
                    setForm(Object.assign({}, form, { name: v }));
                  }
                }),
                h(Input, {
                  value: form.masterName,
                  width: '160px',
                  onChange: function (v) {
                    setForm(Object.assign({}, form, { masterName: v }));
                  }
                })
              ),
              h(
                Row,
                { label: '表达风格 (styleMode)' },
                h(Seg, {
                  value: form.styleMode,
                  options: [
                    { value: 'natural', label: '自然松弛 (natural)' },
                    { value: 'wenyan', label: '文言清雅 (wenyan)' },
                    { value: 'cat_fewshot', label: '灵动少样本 (cat_fewshot)' }
                  ],
                  onChange: function (v) {
                    setForm(Object.assign({}, form, { styleMode: v }));
                  }
                })
              ),
              h(
                Row,
                {
                  stack: true,
                  label: '核心人设 Prompt（当前总前缀 ' + totalLen + ' / 1200 字）',
                  help: totalLen > 1200 ? '已超出 1200 字稳态缓存推荐线，建议精简描述' : '位于动态摘要前，能长期享受 KV Cache 前缀命中'
                },
                h('div', { className: 'fc-bar-track' }, h('div', { className: 'fc-bar-fill', 'data-tone': totalLen > 1200 ? 'err' : totalLen > 950 ? 'warn' : 'ok', style: { width: pct + '%' } })),
                h(Area, {
                  rows: 5,
                  value: form.corePrompt,
                  onChange: function (v) {
                    setForm(Object.assign({}, form, { corePrompt: v }));
                  }
                })
              ),
              h(
                Row,
                { stack: true, label: '语气与句式规则 (voiceRules)' },
                h(Area, {
                  rows: 3,
                  value: form.voiceRules,
                  onChange: function (v) {
                    setForm(Object.assign({}, form, { voiceRules: v }));
                  }
                })
              ),
              h(
                Row,
                { label: '禁忌话题 (forbiddenTopics)' },
                h(Input, {
                  value: form.forbiddenTopics,
                  width: '360px',
                  placeholder: '逗号分隔或简述禁止讨论的内容',
                  onChange: function (v) {
                    setForm(Object.assign({}, form, { forbiddenTopics: v }));
                  }
                })
              )
            )
        ),
        h(
          Group,
          {
            title: '自我身份账本（立场 · 偏好 · 怪癖 · 价值观）',
            desc: '持续演化的个体主体性账本，让小鱼在对话与反思中有真实好恶与边界',
            collapsible: true,
            defaultOpen: false,
            badge: idData
              ? ('立场 ' + ((idData.stances && idData.stances.length) || 0) + ' · 偏好 ' + ((idData.preferences && idData.preferences.length) || 0) + ' · 怪癖 ' + ((idData.quirks && idData.quirks.length) || 0))
              : 'v0.2 身份账本',
            extra: h(Button, { size: 'sm', onClick: loadIdentity }, '刷新')
          },
          h(
            Row,
            { stack: true, label: '记录新的立场 / 偏好 / 怪癖 / 价值观' },
            h(
              'div',
              { className: 'fc-row-ctrl', style: { width: '100%' } },
              h(Select, {
                value: idDraft.kind,
                width: '130px',
                options: [
                  { value: 'stance', label: '立场 (stance)' },
                  { value: 'preference', label: '偏好 (pref)' },
                  { value: 'quirk', label: '怪癖 (quirk)' },
                  { value: 'value', label: '价值观 (value)' }
                ],
                onChange: function (v) {
                  setIdDraft(Object.assign({}, idDraft, { kind: v }));
                }
              }),
              h(Input, {
                value: idDraft.topic,
                width: '190px',
                placeholder: idDraft.kind === 'quirk' ? '触发场景（可选）' : idDraft.kind === 'value' ? '价值观名称' : '主题 / 对象',
                onChange: function (v) {
                  setIdDraft(Object.assign({}, idDraft, { topic: v }));
                }
              }),
              h(Input, {
                value: idDraft.value,
                width: '280px',
                placeholder: idDraft.kind === 'quirk' ? '具体小习惯描述…' : idDraft.kind === 'preference' ? '喜好强度或态度…' : '态度 / 理由描述…',
                onChange: function (v) {
                  setIdDraft(Object.assign({}, idDraft, { value: v }));
                }
              }),
              h(
                Button,
                {
                  size: 'sm',
                  tone: 'primary',
                  onClick: function () {
                    var t = String(idDraft.topic || '').trim();
                    var v = String(idDraft.value || '').trim();
                    if (!t && !v) return;
                    var payload = { kind: idDraft.kind };
                    if (idDraft.kind === 'stance') { payload.topic = t; payload.stance = v || t; }
                    else if (idDraft.kind === 'preference') { payload.topic = t; payload.reason = v; payload.polarity = 0.7; }
                    else if (idDraft.kind === 'quirk') { payload.description = v || t; payload.trigger = t; }
                    else { payload.name = t || v; payload.description = v || t; }
                    api('/identity', { method: 'POST', body: payload }).then(function (r) {
                      if (r && r.ok) {
                        setIdDraft({ kind: idDraft.kind, topic: '', value: '' });
                        props.toast('已写入身份账本');
                        loadIdentity();
                      } else {
                        props.toast((r && r.error) || '写入失败', 'err');
                      }
                    });
                  }
                },
                '写入账本'
              )
            )
          ),
          idData &&
            h(
              Row,
              { stack: true },
              h(
                'div',
                { className: 'fc-identity-grid' },
                h(
                  'div',
                  { className: 'fc-item' },
                  h('strong', null, '立场 Stances (' + ((idData.stances && idData.stances.length) || 0) + ')'),
                  (idData.stances || []).slice(0, 8).map(function (s, i) {
                    return h('div', { key: 'st-' + i, className: 'fc-row-help' }, '· ' + (s.topic || '') + '：' + (s.stance || s.note || ''));
                  })
                ),
                h(
                  'div',
                  { className: 'fc-item' },
                  h('strong', null, '偏好与怪癖 (' + (((idData.preferences && idData.preferences.length) || 0) + ((idData.quirks && idData.quirks.length) || 0)) + ')'),
                  (idData.preferences || []).slice(0, 5).map(function (pr, i) {
                    return h('div', { key: 'pr-' + i, className: 'fc-row-help' }, '· [偏好] ' + (pr.topic || '') + (pr.reason ? ' — ' + pr.reason : ''));
                  }),
                  (idData.quirks || []).slice(0, 5).map(function (qk, i) {
                    return h('div', { key: 'qk-' + i, className: 'fc-row-help' }, '· [怪癖] ' + (qk.description || ''));
                  })
                )
              )
            )
        ),
        h(
          Group,
          {
            title: 'SillyTavern 兼容世界书 (' + wbList.length + ' 条)',
            desc: '支持普通关键词与 /regex/i 正则（独立 30ms 超时沙箱防 ReDoS）',
            collapsible: true,
            defaultOpen: false,
            badge: wbList.length + ' 条规则',
            extra: h(Button, { size: 'sm', onClick: loadWb }, '刷新')
          },
          h(
            Row,
            { stack: true, label: '新增世界书条目' },
            h(
              'div',
              { className: 'fc-row-ctrl', style: { width: '100%' } },
              h(Input, {
                value: wbDraft.name,
                placeholder: '条目名称',
                width: '180px',
                onChange: function (v) {
                  setWbDraft(Object.assign({}, wbDraft, { name: v }));
                }
              }),
              h(Input, {
                value: wbDraft.scope,
                placeholder: 'global 或 group:群号',
                mono: true,
                width: '150px',
                onChange: function (v) {
                  setWbDraft(Object.assign({}, wbDraft, { scope: v }));
                }
              }),
              h(Input, {
                value: wbDraft.keys,
                placeholder: '触发词（逗号分隔，支持 /正则/i）',
                width: '240px',
                onChange: function (v) {
                  setWbDraft(Object.assign({}, wbDraft, { keys: v }));
                }
              }),
              h('span', { className: 'fc-row-help' }, '常驻'),
              h(Switch, {
                checked: wbDraft.constant,
                onChange: function (v) {
                  setWbDraft(Object.assign({}, wbDraft, { constant: v }));
                }
              })
            ),
            h(Area, {
              rows: 3,
              value: wbDraft.content,
              placeholder: '触发时注入上下文的设定内容…',
              onChange: function (v) {
                setWbDraft(Object.assign({}, wbDraft, { content: v }));
              }
            }),
            h(
              Button,
              {
                tone: 'primary',
                size: 'sm',
                onClick: function () {
                  if (!wbDraft.content.trim()) return;
                  api('/worldbook', {
                    method: 'POST',
                    body: wbDraft
                  }).then(function (r) {
                    if (r && r.ok) {
                      setWbDraft({ name: '', scope: 'global', keys: '', priority: 100, constant: false, content: '' });
                      props.toast('世界书条目已添加');
                      loadWb();
                    } else {
                      props.toast((r && r.error) || '添加失败', 'err');
                    }
                  });
                }
              },
              '添加条目'
            ),
            wbList.length === 0
              ? h('div', { className: 'fc-empty' }, '暂无世界书条目')
              : h(
                  'div',
                  { className: 'fc-list' },
                  wbList.map(function (item) {
                    return h(
                      'div',
                      { key: item.id, className: 'fc-item' },
                      h(
                        'div',
                        { className: 'fc-item-head' },
                        h(
                          'div',
                          { className: 'fc-row-ctrl' },
                          h('strong', null, item.name || '未命名'),
                          h(Tag, { tone: 'accent' }, item.scope || 'global'),
                          item.constant ? h(Tag, { tone: 'warn' }, '常驻') : null,
                          Array.isArray(item.keys) && item.keys.length > 0
                            ? h(Tag, null, item.keys.join(', '))
                            : null
                        ),
                        h(ConfirmButton, {
                          label: '删除',
                          onConfirm: function () {
                            api('/worldbook/' + encodeURIComponent(item.id), { method: 'DELETE' }).then(function () {
                              props.toast('已删除世界书条目');
                              loadWb();
                            });
                          }
                        })
                      ),
                      h('div', { className: 'fc-row-help' }, item.content)
                    );
                  })
                )
          )
        )
      );
    }

    function SlangImportTab(props) {
      var sState = React.useState('global');
      var scope = sState[0];
      var setScope = sState[1];
      var listState = React.useState([]);
      var list = listState[0];
      var setList = listState[1];
      var scopesState = React.useState([]);
      var knownScopes = scopesState[0];
      var setKnownScopes = scopesState[1];
      var styleState = React.useState({ style: '', expressions: [] });
      var styleData = styleState[0];
      var setStyleData = styleState[1];
      var dState = React.useState({ term: '', meaning: '' });
      var draft = dState[0];
      var setDraft = dState[1];
      var impState = React.useState(null);
      var impReport = impState[0];
      var setImpReport = impState[1];
      var impBusyState = React.useState(false);
      var impBusy = impBusyState[0];
      var setImpBusy = impBusyState[1];
      var restoreRef = React.useState('');
      var restoreText = restoreRef[0];
      var setRestoreText = restoreRef[1];
      var batchState = React.useState([]);
      var batches = batchState[0];
      var setBatches = batchState[1];

      function loadSlang() {
        api('/slang?scope=' + encodeURIComponent(scope || 'global') + '&limit=50').then(function (r) {
          if (r && r.ok) {
            setList(r.entries || []);
            if (Array.isArray(r.scopes)) setKnownScopes(r.scopes);
            if (r.styleData) setStyleData(r.styleData);
          }
        });
        api('/slang/batches').then(function (r) {
          if (r && r.ok && Array.isArray(r.batches)) setBatches(r.batches);
        });
      }
      React.useEffect(loadSlang, [scope]);

      return h(
        React.Fragment,
        null,
        h(
          Group,
          {
            title: '群黑话、群风貌与表达学习 (' + list.length + ' 词)',
            desc: '按群作用域严格隔离，同时展示模型自动总结的群风格与说话方式',
            extra: h(Input, { value: scope, mono: true, width: '160px', placeholder: 'global / group:群号', onChange: setScope })
          },
          knownScopes.length > 0 &&
            h(
              Row,
              { stack: true, label: '快捷切换词表作用域' },
              h(
                'div',
                { className: 'fc-pills-bar' },
                ['global']
                  .concat(
                    knownScopes
                      .map(function (s) { return s.scope; })
                      .filter(function (s) { return s && s !== 'global'; })
                  )
                  .map(function (sc) {
                    var cntObj = knownScopes.find(function (x) { return x.scope === sc; });
                    var label = sc === 'global' ? '全局 global' : sc.indexOf('group:') === 0 ? '群 ' + sc.slice(6) : sc;
                    return h(
                      'button',
                      {
                        key: sc,
                        type: 'button',
                        className: 'fc-filter-pill',
                        'data-active': scope === sc ? 'true' : 'false',
                        onClick: function () { setScope(sc); }
                      },
                      label + (cntObj ? ' (' + cntObj.count + ')' : '')
                    );
                  })
              )
            ),
          (styleData.style || (styleData.expressions && styleData.expressions.length > 0)) &&
            h(
              Row,
              { stack: true, label: '已习得聊风与自然表达' },
              styleData.style && h(Tag, { tone: 'accent' }, '聊风：' + styleData.style),
              styleData.expressions &&
                styleData.expressions.length > 0 &&
                h(
                  'div',
                  { className: 'fc-list', style: { marginTop: '6px' } },
                  styleData.expressions.map(function (ex) {
                    return h(
                      'div',
                      { key: ex.id, className: 'fc-item' },
                      h(
                        'div',
                        { className: 'fc-item-head' },
                        h('strong', null, '当「' + ex.situation + '」时 → 可以「' + ex.style + '」'),
                        h(
                          'div',
                          { className: 'fc-row-ctrl' },
                          h(Tag, null, '出现 ' + (ex.count || 1) + ' 次'),
                          h(ConfirmButton, {
                            label: '删表达',
                            onConfirm: function () {
                              api('/learning/expression/delete', { method: 'POST', body: { scope: scope, id: ex.id } }).then(function () {
                                props.toast('已删除该条习得表达');
                                loadSlang();
                              });
                            }
                          })
                        )
                      ),
                      ex.example && h('div', { className: 'fc-row-help' }, '原句参考：' + ex.example)
                    );
                  })
                )
            ),
          h(
            Row,
            { stack: true, label: '教一条新黑话' },
            h(
              'div',
              { className: 'fc-row-ctrl', style: { width: '100%' } },
              h(Input, {
                value: draft.term,
                placeholder: '词条，如：典 / 草 / 尊嘟',
                width: '180px',
                onChange: function (v) {
                  setDraft(Object.assign({}, draft, { term: v }));
                }
              }),
              h(Input, {
                value: draft.meaning,
                placeholder: '释义与用法语境',
                width: '320px',
                onChange: function (v) {
                  setDraft(Object.assign({}, draft, { meaning: v }));
                }
              }),
              h(
                Button,
                {
                  tone: 'primary',
                  size: 'sm',
                  onClick: function () {
                    if (!draft.term.trim() || !draft.meaning.trim()) return;
                    api('/slang', {
                      method: 'POST',
                      body: { scope: scope || 'global', term: draft.term, meaning: draft.meaning }
                    }).then(function (r) {
                      if (r && r.ok) {
                        setDraft({ term: '', meaning: '' });
                        props.toast('黑话已收录');
                        loadSlang();
                      }
                    });
                  }
                },
                '收录黑话'
              )
            ),
            list.length === 0
              ? h('div', { className: 'fc-empty' }, '当前作用域暂无黑话')
              : h(
                  'div',
                  { className: 'fc-list' },
                  list.map(function (it) {
                    return h(
                      'div',
                      { key: it.id || it.term, className: 'fc-item' },
                      h(
                        'div',
                        { className: 'fc-item-head' },
                        h('strong', null, it.term),
                        h(
                          'div',
                          { className: 'fc-row-ctrl' },
                          h(Tag, null, it.scope),
                          h(Tag, { tone: 'accent' }, '次数 ' + (it.use_count || 1)),
                          it.id &&
                            h(ConfirmButton, {
                              label: '删除',
                              onConfirm: function () {
                                api('/slang/' + encodeURIComponent(it.id), { method: 'DELETE' }).then(function () {
                                  props.toast('已删除黑话');
                                  loadSlang();
                                });
                              }
                            })
                        )
                      ),
                      h('div', { className: 'fc-row-help' }, it.meaning)
                    );
                  })
                )
          )
        ),
        h(
          Group,
          {
            title: '原 dsh-fish-soul 精选无损导入',
            desc: '以只读方式扫描 ~/.dsh/fish-soul，不改动原库数据；仅迁移人格、精选记忆、世界书与黑话',
            collapsible: true,
            defaultOpen: false,
            badge: '数据迁移'
          },
          h(
            Row,
            { label: '导入操作' },
            h(
              Button,
              {
                size: 'sm',
                disabled: impBusy,
                onClick: function () {
                  setImpBusy(true);
                  api('/import/fish-soul', { method: 'POST', body: { dryRun: true } })
                    .then(function (r) {
                      setImpReport(r);
                      props.toast(r && r.ok ? 'Dry-Run 预检完成' : (r && r.error) || '预检失败', r && r.ok ? 'ok' : 'err');
                    })
                    .finally(function () {
                      setImpBusy(false);
                    });
                }
              },
              '预检 Dry-Run'
            ),
            h(ConfirmButton, {
              label: '执行正式导入',
              confirmLabel: '确认写入当前库',
              tone: 'primary',
              disabled: impBusy,
              onConfirm: function () {
                setImpBusy(true);
                api('/import/fish-soul', { method: 'POST', body: { dryRun: false } })
                  .then(function (r) {
                    setImpReport(r);
                    props.toast(r && r.ok ? '精选数据导入完成' : (r && r.error) || '导入失败', r && r.ok ? 'ok' : 'err');
                    props.onRefresh();
                  })
                  .finally(function () {
                    setImpBusy(false);
                  });
              }
            })
          ),
          impReport &&
            h(
              'div',
              { className: 'fc-row fc-row-stack' },
              h('pre', { className: 'fc-code' }, JSON.stringify(impReport, null, 2))
            )
        ),
        h(
          Group,
          {
            title: '3-批次热词学习与 KV 事务回滚 (' + batches.length + ' 批)',
            desc: '三明治卡片 2-Pass 学习自动记录最近 3 批次快照；若发现群梗污染可一键整批回滚',
            collapsible: true,
            defaultOpen: false,
            badge: batches.length + ' 批可退',
            extra: h(
              Button,
              {
                size: 'sm',
                onClick: function () {
                  api('/slang/sandwich-distill', { method: 'POST', body: { scope: scope === 'global' ? '' : scope } }).then(function (r) {
                    props.toast(r && r.ok ? '已完成三明治 2-Pass 词条提炼' : (r && r.error) || '提炼失败', r && r.ok ? 'ok' : 'err');
                    loadSlang();
                  });
                }
              },
              '三明治提炼'
            )
          },
          batches.length === 0
            ? h('div', { className: 'fc-empty' }, '暂无可回滚的三明治学习批次')
            : h(
                'div',
                { className: 'fc-list' },
                batches.map(function (b) {
                  return h(
                    'div',
                    { key: b.batchId || b.batch_id, className: 'fc-item' },
                    h(
                      'div',
                      { className: 'fc-item-head' },
                      h('strong', { className: 'fc-mono' }, b.batchId || b.batch_id),
                      h(
                        'div',
                        { className: 'fc-row-ctrl' },
                        h(Tag, null, b.scope || 'global'),
                        h(Tag, { tone: 'accent' }, '新增 ' + (b.count || b.term_count || 0) + ' 词'),
                        h(ConfirmButton, {
                          label: '回滚此批',
                          confirmLabel: '确认撤销本批词条',
                          onConfirm: function () {
                            var bid = b.batchId || b.batch_id;
                            api('/slang/rollback', { method: 'POST', body: { batchId: bid } }).then(function (r) {
                              props.toast(r && r.ok ? '已回滚批次 ' + bid : (r && r.error) || '回滚失败', r && r.ok ? 'ok' : 'err');
                              loadSlang();
                            });
                          }
                        })
                      )
                    )
                  );
                })
              )
        ),
        h(
          Group,
          { title: '全库快照导出 / 恢复', desc: '用于迁移或灾备还原当前记忆库', collapsible: true, defaultOpen: false, badge: '灾备还原' },
          h(
            Row,
            { label: '导出快照文件' },
            h(
              Button,
              {
                size: 'sm',
                onClick: function () {
                  api('/backup?ownerId=user:master').then(function (r) {
                    if (!r || !r.ok) {
                      props.toast('导出失败', 'err');
                      return;
                    }
                    var blob = new Blob([JSON.stringify(r.snapshot, null, 2)], { type: 'application/json' });
                    var url = URL.createObjectURL(blob);
                    var a = document.createElement('a');
                    a.href = url;
                    a.download = 'fish-core-backup-' + new Date().toISOString().slice(0, 10) + '.json';
                    a.click();
                    URL.revokeObjectURL(url);
                    props.toast('已触发快照下载');
                  });
                }
              },
              '下载 JSON 备份'
            )
          ),
          h(
            Row,
            { stack: true, label: '从快照 JSON 恢复' },
            h(Area, {
              rows: 3,
              mono: true,
              value: restoreText,
              placeholder: '粘贴导出的 snapshot JSON 内容…',
              onChange: setRestoreText
            }),
            h(ConfirmButton, {
              label: '覆盖恢复快照',
              confirmLabel: '确认恢复数据',
              onConfirm: function () {
                try {
                  var parsed = JSON.parse(restoreText);
                  api('/restore', { method: 'POST', body: { snapshot: parsed } }).then(function (r) {
                    props.toast(r && !r.error ? '恢复成功' : r.error || '恢复失败', r && !r.error ? 'ok' : 'err');
                    props.onRefresh();
                  });
                } catch (_e) {
                  props.toast('JSON 解析失败', 'err');
                }
              }
            })
          )
        )
      );
    }

    function QqChannelTab(props) {
      var state = props.qqStatus.data;
      var fetchFailed = props.qqStatus.failed;
      var load = props.qqStatus.reload;
      var tokState = React.useState('');
      var newToken = tokState[0];
      var setNewToken = tokState[1];
      var offSecState = React.useState('');
      var newOfficialSecret = offSecState[0];
      var setNewOfficialSecret = offSecState[1];
      var bakTokState = React.useState('');
      var newBackupToken = bakTokState[0];
      var setNewBackupToken = bakTokState[1];
      var draftState = React.useState(null);
      var draft = draftState[0];
      var netCfg = (props.config && props.config.network) || {};
      var netDraftState = React.useState({
        proxyMode: netCfg.proxyMode || 'auto',
        proxyUrl: netCfg.proxyUrl || '',
        bypassQqMediaProxy: netCfg.bypassQqMediaProxy !== false,
        allowFakeIpForQqMedia: netCfg.allowFakeIpForQqMedia !== false
      });
      var netDraft = netDraftState[0];
      var setNetDraft = netDraftState[1];
      React.useEffect(
        function () {
          setNetDraft({
            proxyMode: netCfg.proxyMode || 'auto',
            proxyUrl: netCfg.proxyUrl || '',
            bypassQqMediaProxy: netCfg.bypassQqMediaProxy !== false,
            allowFakeIpForQqMedia: netCfg.allowFakeIpForQqMedia !== false
          });
        },
        [netCfg.proxyMode, netCfg.proxyUrl, netCfg.bypassQqMediaProxy, netCfg.allowFakeIpForQqMedia]
      );
      var netProbeState = React.useState(null);
      var netProbe = netProbeState[0];
      var setNetProbe = netProbeState[1];

      function scanProxy(forceRefresh) {
        api('/network/proxy' + (forceRefresh ? '?refresh=1' : '')).then(function (r) {
          setNetProbe(r && r.ok ? r.detected || null : { failed: true });
        }).catch(function () { setNetProbe({ failed: true }); });
      }

      var busyState = React.useState(false);
      var busy = busyState[0];
      var edits = React.useRef(0);
      function setDraft(next) {
        edits.current += 1;
        draftState[1](next);
      }
      React.useEffect(function () { scanProxy(false); }, []);
      React.useEffect(function () {
        if (state && !edits.current) draftState[1](state.qq);
      }, [state]);

      if (!draft) return fetchFailed
        ? h('div', { role: 'alert', className: 'fc-banner' }, '无法读取 QQ 状态。', h(Button, { onClick: load }, '重试'))
        : h('div', { className: 'fc-empty' }, '正在加载 QQ 通道状态…');
      var conn = state.connection || {};
      var anti = state.antiBan || {};
      var running = state.qq;
      var dirty = Boolean(edits.current || newToken.trim() || newOfficialSecret.trim() || newBackupToken.trim());
      function runAction(path, body, message, onSuccess) {
        if (busy) return;
        busyState[1](true);
        api(path, { method: 'POST', body: body }).then(function (r) {
          if (!r || !r.ok) { props.toast((r && r.error) || '操作失败，请同步状态', 'err'); return; }
          if (onSuccess) onSuccess();
          props.toast(message);
          props.onRefresh();
        }).catch(function () { props.toast('请求未确认，请先同步 QQ 状态', 'err'); })
          .finally(function () { busyState[1](false); });
      }

      function saveQq() {
        var ij = draft.groupInterject || {};
        var qh = draft.quietHours || {};
        var payload = {
          enabled: Boolean(draft.enabled),
          backend: draft.backend || 'onebot_ws',
          riskProfile: draft.riskProfile || 'standard',
          wsUrl: draft.wsUrl,
          reverseWsHost: draft.reverseWsHost || '127.0.0.1',
          reverseWsPort: Number(draft.reverseWsPort || 3002),
          reverseWsPath: draft.reverseWsPath || '/onebot/v11/ws',
          milkyBaseUrl: draft.milkyBaseUrl || 'http://127.0.0.1:3000',
          milkyEventUrl: draft.milkyEventUrl || '',
          officialAppId: draft.officialAppId || '',
          officialSandbox: Boolean(draft.officialSandbox),
          backupEnabled: Boolean(draft.backupEnabled),
          backupBackend: draft.backupBackend || 'official_bot',
          backupWsUrl: draft.backupWsUrl || '',
          backupMilkyBaseUrl: draft.backupMilkyBaseUrl || '',
          masterQqUin: draft.masterQqUin,
          allFriends: Boolean(draft.allFriends),
          groupsEnabled: Boolean(draft.groupsEnabled),
          allGroups: Boolean(draft.allGroups),
          groupMentionOnly: Boolean(draft.groupMentionOnly),
          groupInterject: {
            enabled: Boolean(ij.enabled),
            minIntervalMin: Math.max(1, Math.round(Number(valueOr(ij.minIntervalMin, 15)) || 15)),
            maxIntervalMin: Math.max(1, Math.round(Number(valueOr(ij.maxIntervalMin, 60)) || 60)),
            minBurstReplies: Math.max(1, Math.round(Number(valueOr(ij.minBurstReplies, 5)) || 5)),
            maxBurstReplies: Math.max(1, Math.round(Number(valueOr(ij.maxBurstReplies, 20)) || 20)),
            sessionIdleMin: Math.max(1, Math.round(Number(valueOr(ij.sessionIdleMin, 10)) || 10)),
            minJoinProbability: Math.max(0, Math.min(1, Number(valueOr(ij.minJoinProbability, 0.2))))
          },
          quietHours: {
            enabled: qh.enabled !== false,
            startHour: Math.max(0, Math.min(23, Math.floor(Number(valueOr(qh.startHour, 1))))),
            endHour: Math.max(0, Math.min(23, Math.floor(Number(valueOr(qh.endHour, 7))))),
            allowMaster: qh.allowMaster !== false
          },
          privateAllowList: draft.privateAllowList || [],
          groupAllowList: draft.groupAllowList || [],
          groupBlockList: draft.groupBlockList || [],
          userBlockList: draft.userBlockList || []
        };
        if (newToken.trim()) payload.accessToken = newToken.trim();
        if (newOfficialSecret.trim()) payload.officialClientSecret = newOfficialSecret.trim();
        if (newBackupToken.trim()) payload.backupAccessToken = newBackupToken.trim();
        var submitted = edits.current;
        runAction('/qq/config', payload, payload.enabled ? 'QQ 通道配置已保存，正在重新连接' : 'QQ 通道已关闭', function () {
          // 只确认提交时的版本。慢请求返回时，保留发送后继续编辑的表单和新输入。
          if (edits.current === submitted) edits.current = 0;
          setNewToken(function (v) { return v === newToken ? '' : v; });
          setNewOfficialSecret(function (v) { return v === newOfficialSecret ? '' : v; });
          setNewBackupToken(function (v) { return v === newBackupToken ? '' : v; });
        });
      }

      var ijObj = draft.groupInterject || {
        enabled: false,
        minIntervalMin: 15,
        maxIntervalMin: 60,
        minBurstReplies: 5,
        maxBurstReplies: 20,
        sessionIdleMin: 10,
        minJoinProbability: 0.2
      };
      var interjectStates = Array.isArray(state && state.interjectStates) ? state.interjectStates : [];
      var qhObj = draft.quietHours || { enabled: true, startHour: 1, endHour: 7, allowMaster: true };

      var liveMode = running.groupMentionOnly ? '@、点名或引用回复' :
        running.groupInterject && running.groupInterject.enabled ? '对话延续与偶发插话' : '点名回复与对话延续';
      var allowed = (draft.groupAllowList || []).filter(function (id) {
        return !(draft.groupBlockList || []).map(String).includes(String(id));
      });
      function toggleRow(key, label, help) {
        return h(Row, { label: label, help: help }, h(Switch, {
          label: label, checked: draft[key], onChange: function (value) {
            var next = Object.assign({}, draft);
            next[key] = value;
            setDraft(next);
          }
        }));
      }
      return h(React.Fragment, null,
        fetchFailed && h('div', { role: 'alert', className: 'fc-banner' }, '更新失败，以下是上次读取的状态。', h(Button, { onClick: load }, '重试')),
        h(GroupSignal, { live: state, stale: fetchFailed, detail: true, mode: liveMode,
          actions: h('div', { className: 'fc-row-ctrl' },
            anti.tripped && h(ConfirmButton, {
              label: '解除熔断', confirmLabel: '已核实风险，确认解除', tone: 'danger', disabled: busy || fetchFailed,
              onConfirm: function () { runAction('/qq/reset-breaker', {}, '熔断已解除，静默时段与群权限仍然生效'); }
            }),
            h(Button, { size: 'sm', disabled: busy || fetchFailed, tone: running.paused ? 'primary' : 'default',
              onClick: function () {
                runAction('/qq/pause', { paused: !running.paused }, running.paused ? '已恢复 QQ 自动回复' : '已暂停 QQ 自动回复');
              }
            }, running.paused ? '恢复 QQ 回复' : '暂停 QQ 回复')
          )
        }),
        h('div', { className: 'fc-section-title fc-save-row' },
          h('h2', null, '回复设置'),
          h('div', { className: 'fc-row-ctrl' },
            dirty && h('small', null, '更改未保存'),
            h(Button, { tone: 'primary', disabled: busy || fetchFailed || !dirty, onClick: saveQq }, icon('check', 15), '保存 QQ 配置'))
        ),
        h(Group, { title: '群聊范围', badge: !draft.groupsEnabled ? '已关闭' : draft.allGroups ? '全部未屏蔽群' : '放行 ' + allowed.length + ' 个群' },
          toggleRow('enabled', '启用 QQ 通道', '私聊与群聊共用此开关。'),
          toggleRow('groupsEnabled', '开启群聊', '只接收放行群的消息，屏蔽名单优先。'),
          toggleRow('allGroups', '放行所有群', '关闭时只接收白名单中的群。'),
          h(Row, { stack: true, label: '群聊白名单',
            help: draft.allGroups ? '放行所有群时，白名单只保留、不生效。' : draft.groupsEnabled && !allowed.length ? '目前没有可回复的群。请添加群号并保存，已屏蔽的群不会放行。' : '输入群号后按回车或点添加。' },
            h(PillEditor, { items: draft.groupAllowList, placeholder: '添加允许发言的 QQ 群号',
              onChange: function (v) { setDraft(Object.assign({}, draft, { groupAllowList: v })); } })
          ),
          h(Row, { stack: true, label: '群聊屏蔽名单', help: '即使被 @，也不会在这些群里回复。' },
            h(PillEditor, { items: draft.groupBlockList, placeholder: '添加屏蔽的 QQ 群号',
              onChange: function (v) { setDraft(Object.assign({}, draft, { groupBlockList: v })); } }))
        ),
        h(Group, { title: '回复时机' },
          toggleRow('groupMentionOnly', '仅在被叫到时回复', '包括 @、直接喊名字和引用自己的消息。关闭后可以延续刚才的对话。'),
          h(Row, { label: '偶发插话', help: draft.groupMentionOnly ? '仅被叫到时回复已开启，插话不会触发。' : '只在评估窗口内判断是否参与，不保证每次都会接话。' },
            h(Switch, { label: '偶发插话', checked: ijObj.enabled, onChange: function (v) {
              setDraft(Object.assign({}, draft, { groupInterject: Object.assign({}, ijObj, { enabled: v }) }));
            } })),
          ijObj.enabled &&
            h(
              Row,
              {
                label: '随机插话窗口 (分钟)',
                help: '按群分别在最小~最大分钟之间随机抽取下次评估时间；到点后仅当真人发言时调用一次非思考决策模型决定是否接话'
              },
              h(Input, {
                value: String(valueOr(ijObj.minIntervalMin, 15)),
                mono: true,
                width: '72px',
                onChange: function (v) {
                  setDraft(Object.assign({}, draft, { groupInterject: Object.assign({}, ijObj, { minIntervalMin: v }) }));
                }
              }),
              h('span', { className: 'fc-row-help' }, '至'),
              h(Input, {
                value: String(valueOr(ijObj.maxIntervalMin, 60)),
                mono: true,
                width: '72px',
                onChange: function (v) {
                  setDraft(Object.assign({}, draft, { groupInterject: Object.assign({}, ijObj, { maxIntervalMin: v }) }));
                }
              }),
              h('span', { className: 'fc-row-help' }, '分钟')
            ),
          ijObj.enabled &&
            h(
              Row,
              {
                label: '接话后群内总回复句数范围',
                help: '决定接话后，期间可回复群内任意人类群友的消息，全群累计达到该随机上限后自动收手进入下一窗口'
              },
              h(Input, {
                value: String(valueOr(ijObj.minBurstReplies, 5)),
                mono: true,
                width: '72px',
                onChange: function (v) {
                  setDraft(Object.assign({}, draft, { groupInterject: Object.assign({}, ijObj, { minBurstReplies: v }) }));
                }
              }),
              h('span', { className: 'fc-row-help' }, '至'),
              h(Input, {
                value: String(valueOr(ijObj.maxBurstReplies, 20)),
                mono: true,
                width: '72px',
                onChange: function (v) {
                  setDraft(Object.assign({}, draft, { groupInterject: Object.assign({}, ijObj, { maxBurstReplies: v }) }));
                }
              }),
              h('span', { className: 'fc-row-help' }, '句（空闲'),
              h(Input, {
                value: String(valueOr(ijObj.sessionIdleMin, 10)),
                mono: true,
                width: '60px',
                onChange: function (v) {
                  setDraft(Object.assign({}, draft, { groupInterject: Object.assign({}, ijObj, { sessionIdleMin: v }) }));
                }
              }),
              h('span', { className: 'fc-row-help' }, '分结束 · 门槛概率'),
              h(Input, {
                value: String(valueOr(ijObj.minJoinProbability, 0.2)),
                mono: true,
                width: '68px',
                onChange: function (v) {
                  setDraft(Object.assign({}, draft, { groupInterject: Object.assign({}, ijObj, { minJoinProbability: v }) }));
                }
              }),
              h('span', { className: 'fc-row-help' }, ')')
            ),
          ijObj.enabled &&
            interjectStates.length > 0 &&
            h(
              Row,
              { stack: true, label: '各群偶发插话实时窗口状态' },
              h(
                'div',
                { style: { display: 'flex', flexDirection: 'column', gap: '6px', width: '100%' } },
                interjectStates.slice(0, 8).map(function (st) {
                  var activeText = st.active
                    ? '接话中 ' + st.active.repliedCount + '/' + st.active.maxReplies + ' 句 · ' + (st.active.valueAdd || '群聊互动中')
                    : (st.nextWindowAt > Date.now()
                      ? '等待窗口（约 ' + Math.max(1, Math.ceil((st.nextWindowAt - Date.now()) / 60000)) + ' 分钟后可评估）'
                      : '窗口已就绪（等待下条真人发言）');
                  var decText = st.lastDecision
                    ? ' · 上次决策 p=' + st.lastDecision.prob + (st.lastDecision.joined ? ' [已加入]' : ' [未加入]')
                    : '';
                  return h(
                    'div',
                    { key: st.groupId, style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '12px' } },
                    h(Tag, { tone: st.active ? 'ok' : 'default' }, '群 ' + st.groupId),
                    h('span', { className: 'fc-row-help' }, activeText + decText)
                  );
                })
              )
            ),
          h(
            Row,
            { label: '静默时段' },
            h('span', { className: 'fc-row-help' }, '启用'),
            h(Switch, {
              label: '开启静默时段', checked: qhObj.enabled !== false,
              onChange: function (v) {
                setDraft(Object.assign({}, draft, { quietHours: Object.assign({}, qhObj, { enabled: v }) }));
              }
            }),
            h(Input, {
              value: String(valueOr(qhObj.startHour, 1)),
              mono: true,
              width: '70px',
              placeholder: '开始时',
              onChange: function (v) {
                setDraft(Object.assign({}, draft, { quietHours: Object.assign({}, qhObj, { startHour: v }) }));
              }
            }),
            h('span', { className: 'fc-row-help' }, '时 至'),
            h(Input, {
              value: String(valueOr(qhObj.endHour, 7)),
              mono: true,
              width: '70px',
              placeholder: '结束时',
              onChange: function (v) {
                setDraft(Object.assign({}, draft, { quietHours: Object.assign({}, qhObj, { endHour: v }) }));
              }
            }),
            h('span', { className: 'fc-row-help' }, '时 · 放行主人'),
            h(Switch, {
              label: '静默时放行主人', checked: qhObj.allowMaster !== false,
              onChange: function (v) {
                setDraft(Object.assign({}, draft, { quietHours: Object.assign({}, qhObj, { allowMaster: v }) }));
              }
            })
          )
        ),
        h(Group, { title: '连接与协议', collapsible: true, defaultOpen: !conn.connected,
          badge: (conn.activeBackend || running.backend || 'onebot_ws') + (conn.activeRole === 'backup' ? ' · 备用' : ' · 主通道') },
          h(
            Row,
            { label: '接入协议模式', help: '支持 OneBot v11 正/反向 WS（NapCat / LLBot / Lagrange）、Milky（MIT）与官方 Bot API' },
            h(Seg, {
              value: draft.backend || 'onebot_ws',
              options: [
                { value: 'onebot_ws', label: 'OneBot 正向WS' },
                { value: 'onebot_reverse_ws', label: 'OneBot 反向WS' },
                { value: 'milky', label: 'Milky 协议' },
                { value: 'official_bot', label: '官方 Bot API' }
              ],
              onChange: function (v) {
                setDraft(Object.assign({}, draft, { backend: v }));
              }
            })
          ),
          h(
            Row,
            { label: '防踢防封端侧画像', help: '按所连后端自动屏蔽高频 OIDB/戳一戳/在输入与全量拉历史等易踢易封动作' },
            h(Seg, {
              value: draft.riskProfile || 'standard',
              options: [
                { value: 'standard', label: '标准全能力' },
                { value: 'napcat_safe', label: 'NapCat 抗踢' },
                { value: 'protocol_strict', label: '极简防封' },
                { value: 'official_bot', label: '官方合规' }
              ],
              onChange: function (v) {
                setDraft(Object.assign({}, draft, { riskProfile: v }));
              }
            })
          ),
          (draft.backend || 'onebot_ws') === 'onebot_ws' &&
            h(
              Row,
              { label: 'OneBot 正向 WS 与主人 QQ' },
              h(Input, {
                value: draft.wsUrl,
                mono: true,
                width: '230px',
                onChange: function (v) {
                  setDraft(Object.assign({}, draft, { wsUrl: v }));
                }
              }),
              h(Input, {
                value: draft.masterQqUin,
                mono: true,
                width: '140px',
                placeholder: '主人 QQ 号',
                onChange: function (v) {
                  setDraft(Object.assign({}, draft, { masterQqUin: v }));
                }
              })
            ),
          draft.backend === 'onebot_reverse_ws' &&
            h(
              Row,
              { label: 'OneBot 反向 WS 监听（Host / Port / Path）与主人 QQ' },
              h(Input, {
                value: draft.reverseWsHost || '127.0.0.1',
                mono: true,
                width: '120px',
                onChange: function (v) { setDraft(Object.assign({}, draft, { reverseWsHost: v })); }
              }),
              h(Input, {
                value: String(draft.reverseWsPort || 3002),
                mono: true,
                width: '80px',
                onChange: function (v) { setDraft(Object.assign({}, draft, { reverseWsPort: Number(v) || 3002 })); }
              }),
              h(Input, {
                value: draft.reverseWsPath || '/onebot/v11/ws',
                mono: true,
                width: '160px',
                onChange: function (v) { setDraft(Object.assign({}, draft, { reverseWsPath: v })); }
              }),
              h(Input, {
                value: draft.masterQqUin,
                mono: true,
                width: '130px',
                placeholder: '主人 QQ 号',
                onChange: function (v) { setDraft(Object.assign({}, draft, { masterQqUin: v })); }
              })
            ),
          draft.backend === 'milky' &&
            h(
              Row,
              { label: 'Milky 服务地址与主人 QQ' },
              h(Input, {
                value: draft.milkyBaseUrl || 'http://127.0.0.1:3000',
                mono: true,
                width: '220px',
                placeholder: 'http://127.0.0.1:3000',
                onChange: function (v) { setDraft(Object.assign({}, draft, { milkyBaseUrl: v })); }
              }),
              h(Input, {
                value: draft.milkyEventUrl || '',
                mono: true,
                width: '210px',
                placeholder: '事件 WS URL（留空自动推导）',
                onChange: function (v) { setDraft(Object.assign({}, draft, { milkyEventUrl: v })); }
              }),
              h(Input, {
                value: draft.masterQqUin,
                mono: true,
                width: '130px',
                placeholder: '主人 QQ 号',
                onChange: function (v) { setDraft(Object.assign({}, draft, { masterQqUin: v })); }
              })
            ),
          draft.backend === 'official_bot' &&
            h(
              Row,
              { label: '官方 QQ Bot AppID / ClientSecret / 沙箱' },
              h(Input, {
                value: draft.officialAppId || '',
                mono: true,
                width: '150px',
                placeholder: 'AppID',
                onChange: function (v) { setDraft(Object.assign({}, draft, { officialAppId: v })); }
              }),
              h(Input, {
                type: 'password',
                value: newOfficialSecret,
                width: '190px',
                placeholder: draft.hasOfficialSecret ? '已设置密钥（留空保持不变）' : 'ClientSecret',
                onChange: setNewOfficialSecret
              }),
              h('span', { className: 'fc-row-help' }, '沙箱环境'),
              h(Switch, {
                checked: Boolean(draft.officialSandbox),
                onChange: function (v) { setDraft(Object.assign({}, draft, { officialSandbox: v })); }
              })
            ),
          h(
            Row,
            { label: '主备掉线自动热切换', help: '主通道持续断线达到设定时长后切换至备用通道（如官方 Bot API 或备用 OneBot 端），主通道恢复后自动切回' },
            h(Switch, {
              checked: Boolean(draft.backupEnabled),
              onChange: function (v) { setDraft(Object.assign({}, draft, { backupEnabled: v })); }
            }),
            draft.backupEnabled &&
              h(Seg, {
                value: draft.backupBackend || 'official_bot',
                options: [
                  { value: 'official_bot', label: '备:官方 Bot' },
                  { value: 'onebot_ws', label: '备:OneBot WS' },
                  { value: 'milky', label: '备:Milky' }
                ],
                onChange: function (v) { setDraft(Object.assign({}, draft, { backupBackend: v })); }
              }),
            draft.backupEnabled &&
              (draft.backupBackend === 'onebot_ws' || draft.backupBackend === 'milky') &&
              h(Input, {
                value: draft.backupBackend === 'milky' ? (draft.backupMilkyBaseUrl || '') : (draft.backupWsUrl || ''),
                mono: true,
                width: '210px',
                placeholder: draft.backupBackend === 'milky' ? '备用 Milky URL' : '备用 OneBot WS URL',
                onChange: function (v) {
                  setDraft(Object.assign({}, draft, draft.backupBackend === 'milky' ? { backupMilkyBaseUrl: v } : { backupWsUrl: v }));
                }
              })
          ),
          h(
            Row,
            {
              label: 'OneBot Access Token（脱敏保护）',
              help: draft.hasAccessToken ? '已设置密钥（安全策略不回显原文，留空则保持不变）' : '尚未设置 Token'
            },
            h(Input, {
              type: 'password',
              value: newToken,
              placeholder: '如需修改请在此输入新 Token…',
              width: '260px',
              onChange: setNewToken
            })
          )
        ),
        h(Group, { title: '私聊与个人名单', collapsible: true, defaultOpen: false,
          desc: draft.blocklistFilePath ? '群屏蔽同步文件：' + draft.blocklistFilePath : '管理好友与个人屏蔽范围' },
          toggleRow('allFriends', '放行所有好友', '未开启时只允许主人和白名单好友私聊。'),
          h(
            Row,
            { stack: true, label: '私聊白名单' },
            h(PillEditor, {
              items: draft.privateAllowList,
              placeholder: '添加私聊好友 QQ 号',
              onChange: function (v) {
                setDraft(Object.assign({}, draft, { privateAllowList: v }));
              }
            })
          ),
          h(
            Row,
            { stack: true, label: '个人屏蔽名单' },
            h(PillEditor, {
              items: draft.userBlockList,
              placeholder: '添加屏蔽个人 QQ 号',
              onChange: function (v) {
                setDraft(Object.assign({}, draft, { userBlockList: v }));
              }
            })
          )
        ),
        h(
          Group,
          {
            title: 'VPN / 代理端口与图片接收适配',
            desc: '自动兼容 Clash/Mihomo Fake-IP (198.18.x.x) 与本地代理端口，防止开启代理后 QQ 图片/表情包/语音下载失败或本地侧车回环中断',
            collapsible: true,
            defaultOpen: false,
            badge: '网络与代理',
            extra: h(
              'div',
              { className: 'fc-row-ctrl' },
              h(Button, { size: 'sm', onClick: function () { scanProxy(true); } }, '重新探测代理端口'),
              h(
                Button,
                {
                  size: 'sm',
                  tone: 'primary',
                  onClick: function () {
                    props.onSaveConfig({
                      network: {
                        proxyMode: netDraft.proxyMode,
                        proxyUrl: String(netDraft.proxyUrl || '').trim(),
                        bypassQqMediaProxy: netDraft.bypassQqMediaProxy,
                        allowFakeIpForQqMedia: netDraft.allowFakeIpForQqMedia
                      }
                    }, 'VPN/代理适配配置已保存');
                  }
                },
                '保存代理适配'
              )
            )
          },
          h(
            Row,
            { label: '本机代理端口探测状态' },
            netProbe && netProbe.failed ? h(State, { tone: 'warn', label: '探测失败，请重试' }) :
            netProbe && netProbe.detectedProxyUrl
              ? h(State, { tone: 'accent', label: '检测到代理: ' + netProbe.detectedProxyUrl + ' (' + netProbe.source + ')' })
              : h(State, { tone: 'ok', label: '未检测到冲突代理端口' }),
            netProbe && Array.isArray(netProbe.activePorts) && netProbe.activePorts.length > 0 &&
              netProbe.activePorts.slice(0, 4).map(function (pt) {
                var pUrl = 'http://127.0.0.1:' + pt;
                return h(
                  Button,
                  {
                    key: 'port-' + pt,
                    size: 'sm',
                    onClick: function () {
                      setNetDraft(Object.assign({}, netDraft, { proxyMode: 'custom', proxyUrl: pUrl }));
                      props.toast('已填入本地代理 ' + pUrl);
                    }
                  },
                  '使用 :' + pt
                );
              })
          ),
          h(
            Row,
            { label: '媒体下载代理策略 (proxyMode)' },
            h(Seg, {
              value: netDraft.proxyMode,
              options: [
                { value: 'auto', label: '自动降级 (直连优先→代理兜底)' },
                { value: 'direct', label: '强制直连' },
                { value: 'custom', label: '指定 VPN 端口' }
              ],
              onChange: function (v) {
                setNetDraft(Object.assign({}, netDraft, { proxyMode: v }));
              }
            }),
            h(Input, {
              value: netDraft.proxyUrl,
              mono: true,
              width: '200px',
              placeholder: 'http://127.0.0.1:7890',
              onChange: function (v) {
                setNetDraft(Object.assign({}, netDraft, { proxyUrl: v }));
              }
            })
          ),
          h(
            Row,
            { label: 'Clash Fake-IP 与侧车回环保护' },
            h('span', { className: 'fc-row-help' }, '允许 QQ CDN Fake-IP (198.18.x.x)'),
            h(Switch, {
              checked: netDraft.allowFakeIpForQqMedia,
              onChange: function (v) {
                setNetDraft(Object.assign({}, netDraft, { allowFakeIpForQqMedia: v }));
              }
            }),
            h('span', { className: 'fc-row-help' }, 'QQ媒体与127.0.0.1侧车绕过代理'),
            h(Switch, {
              checked: netDraft.bypassQqMediaProxy,
              onChange: function (v) {
                setNetDraft(Object.assign({}, netDraft, { bypassQqMediaProxy: v }));
              }
            })
          )
        )
      );
    }

    function FishShieldTab(props) {
      var cfgLearn = (props.config && props.config.learning) || {};
      var sState = React.useState({ entries: [], stats: {} });
      var shield = sState[0];
      var setShield = sState[1];
      var lState = React.useState(null);
      var learnStats = lState[0];
      var setLearnStats = lState[1];
      var fState = React.useState({
        enabled: cfgLearn.enabled !== false,
        groupPrimary: cfgLearn.groupPrimary !== false,
        learnInPrivate: Boolean(cfgLearn.learnInPrivate),
        extractGroupMemories: cfgLearn.extractGroupMemories !== false,
        autoShieldBots: cfgLearn.autoShieldBots !== false,
        ignoreBotReplies: cfgLearn.ignoreBotReplies !== false,
        batchTriggerLines: String(valueOr(cfgLearn.batchTriggerLines, 15)),
        idleFlushSec: String(valueOr(cfgLearn.idleFlushSec, 90)),
        minIntervalSec: String(valueOr(cfgLearn.minIntervalSec, 45)),
        autoShieldThreshold: String(valueOr(cfgLearn.autoShieldThreshold, 75)),
        allowHighHumanlikeAi: cfgLearn.allowHighHumanlikeAi !== false,
        humanlikePassThreshold: String(valueOr(cfgLearn.humanlikePassThreshold, 75)),
        adaptiveHumanlikeRules: cfgLearn.adaptiveHumanlikeRules !== false,
        dailyRescanEnabled: cfgLearn.dailyRescanEnabled !== false,
        dailyRescanWindowDays: String(valueOr(cfgLearn.dailyRescanWindowDays, 7)),
        afengEnabled: (cfgLearn.afengDetector && cfgLearn.afengDetector.enabled) !== false,
        afengUins: ((cfgLearn.afengDetector && Array.isArray(cfgLearn.afengDetector.assistantUins) ? cfgLearn.afengDetector.assistantUins : []).join(',')),
        afengNames: ((cfgLearn.afengDetector && Array.isArray(cfgLearn.afengDetector.assistantNames) ? cfgLearn.afengDetector.assistantNames : []).join(',')),
        afengMinSamples: String(valueOr(cfgLearn.afengDetector && cfgLearn.afengDetector.minHumanSamples, 50)),
        afengAutoLearn: (cfgLearn.afengDetector && cfgLearn.afengDetector.autoLearnVerifiedHuman) !== false,
        afengGroupRules: (cfgLearn.afengDetector && cfgLearn.afengDetector.groupRules && typeof cfgLearn.afengDetector.groupRules === 'object') ? cfgLearn.afengDetector.groupRules : {}
      });
      var learnForm = fState[0];
      var setLearnForm = fState[1];
      React.useEffect(
        function () {
          setLearnForm({
            enabled: cfgLearn.enabled !== false,
            groupPrimary: cfgLearn.groupPrimary !== false,
            learnInPrivate: Boolean(cfgLearn.learnInPrivate),
            extractGroupMemories: cfgLearn.extractGroupMemories !== false,
            autoShieldBots: cfgLearn.autoShieldBots !== false,
            ignoreBotReplies: cfgLearn.ignoreBotReplies !== false,
            batchTriggerLines: String(valueOr(cfgLearn.batchTriggerLines, 15)),
            idleFlushSec: String(valueOr(cfgLearn.idleFlushSec, 90)),
            minIntervalSec: String(valueOr(cfgLearn.minIntervalSec, 45)),
            autoShieldThreshold: String(valueOr(cfgLearn.autoShieldThreshold, 75)),
            allowHighHumanlikeAi: cfgLearn.allowHighHumanlikeAi !== false,
            humanlikePassThreshold: String(valueOr(cfgLearn.humanlikePassThreshold, 75)),
            adaptiveHumanlikeRules: cfgLearn.adaptiveHumanlikeRules !== false,
            dailyRescanEnabled: cfgLearn.dailyRescanEnabled !== false,
            dailyRescanWindowDays: String(valueOr(cfgLearn.dailyRescanWindowDays, 7)),
            afengEnabled: (cfgLearn.afengDetector && cfgLearn.afengDetector.enabled) !== false,
            afengUins: ((cfgLearn.afengDetector && Array.isArray(cfgLearn.afengDetector.assistantUins) ? cfgLearn.afengDetector.assistantUins : []).join(',')),
            afengNames: ((cfgLearn.afengDetector && Array.isArray(cfgLearn.afengDetector.assistantNames) ? cfgLearn.afengDetector.assistantNames : []).join(',')),
            afengMinSamples: String(valueOr(cfgLearn.afengDetector && cfgLearn.afengDetector.minHumanSamples, 50)),
            afengAutoLearn: (cfgLearn.afengDetector && cfgLearn.afengDetector.autoLearnVerifiedHuman) !== false,
            afengGroupRules: (cfgLearn.afengDetector && cfgLearn.afengDetector.groupRules && typeof cfgLearn.afengDetector.groupRules === 'object') ? cfgLearn.afengDetector.groupRules : {}
          });
        },
        [
          cfgLearn.enabled,
          cfgLearn.groupPrimary,
          cfgLearn.learnInPrivate,
          cfgLearn.extractGroupMemories,
          cfgLearn.autoShieldBots,
          cfgLearn.ignoreBotReplies,
          cfgLearn.batchTriggerLines,
          cfgLearn.idleFlushSec,
          cfgLearn.minIntervalSec,
          cfgLearn.autoShieldThreshold,
          cfgLearn.allowHighHumanlikeAi,
          cfgLearn.humanlikePassThreshold,
          cfgLearn.adaptiveHumanlikeRules,
          cfgLearn.dailyRescanEnabled,
          cfgLearn.dailyRescanWindowDays,
          cfgLearn.afengDetector
        ]
      );

      var uidState = React.useState('');
      var uid = uidState[0];
      var setUid = uidState[1];
      var reasonState = React.useState('');
      var reason = reasonState[0];
      var setReason = reasonState[1];
      var distillOutState = React.useState(null);
      var distillOut = distillOutState[0];
      var setDistillOut = distillOutState[1];
      var busyState = React.useState(false);
      var learnBusy = busyState[0];
      var setLearnBusy = busyState[1];
      var rosterTabState = React.useState('shielded');
      var rosterTab = rosterTabState[0];
      var setRosterTab = rosterTabState[1];
      var rosterQueryState = React.useState('');
      var rosterQuery = rosterQueryState[0];
      var setRosterQuery = rosterQueryState[1];
      var rosterSrcState = React.useState('all');
      var rosterSource = rosterSrcState[0];
      var setRosterSource = rosterSrcState[1];
      var rosterLimitState = React.useState(10);
      var rosterLimit = rosterLimitState[0];
      var setRosterLimit = rosterLimitState[1];
      var ruleGidState = React.useState('');
      var ruleGid = ruleGidState[0];
      var setRuleGid = ruleGidState[1];
      var ruleUinsState = React.useState('');
      var ruleUins = ruleUinsState[0];
      var setRuleUins = ruleUinsState[1];
      var ruleNamesState = React.useState('');
      var ruleNames = ruleNamesState[0];
      var setRuleNames = ruleNamesState[1];
      var ruleMinState = React.useState('50');
      var ruleMinSamples = ruleMinState[0];
      var setRuleMinSamples = ruleMinState[1];
      var ruleEnabledState = React.useState(true);
      var ruleEnabled = ruleEnabledState[0];
      var setRuleEnabled = ruleEnabledState[1];

      var cfgDeep = (cfgLearn && cfgLearn.deepLearning) || {};
      var deepStatusState = React.useState(null);
      var deepStatus = deepStatusState[0];
      var setDeepStatus = deepStatusState[1];
      var deepBusyState = React.useState(false);
      var deepBusy = deepBusyState[0];
      var setDeepBusy = deepBusyState[1];
      var deepOutState = React.useState(null);
      var deepRunOut = deepOutState[0];
      var setDeepRunOut = deepOutState[1];
      var deepFormState = React.useState({
        enabled: cfgDeep.enabled !== false,
        usePro: cfgDeep.usePro === true,
        effort: String(cfgDeep.effort || 'high'),
        dailyEnabled: cfgDeep.dailyEnabled !== false,
        weeklyEnabled: cfgDeep.weeklyEnabled !== false,
        dailyHour: String(valueOr(cfgDeep.dailyHour, 22)),
        weeklyDay: String(valueOr(cfgDeep.weeklyDay, 0)),
        preferOffPeak: cfgDeep.preferOffPeak !== false,
        minMessagesDaily: String(valueOr(cfgDeep.minMessagesDaily, 15)),
        minMessagesWeekly: String(valueOr(cfgDeep.minMessagesWeekly, 40)),
        injectIntoChat: cfgDeep.injectIntoChat !== false
      });
      var deepForm = deepFormState[0];
      var setDeepForm = deepFormState[1];
      React.useEffect(
        function () {
          var nextDeep = (cfgLearn && cfgLearn.deepLearning) || {};
          setDeepForm({
            enabled: nextDeep.enabled !== false,
            usePro: nextDeep.usePro === true,
            effort: String(nextDeep.effort || 'high'),
            dailyEnabled: nextDeep.dailyEnabled !== false,
            weeklyEnabled: nextDeep.weeklyEnabled !== false,
            dailyHour: String(valueOr(nextDeep.dailyHour, 22)),
            weeklyDay: String(valueOr(nextDeep.weeklyDay, 0)),
            preferOffPeak: nextDeep.preferOffPeak !== false,
            minMessagesDaily: String(valueOr(nextDeep.minMessagesDaily, 15)),
            minMessagesWeekly: String(valueOr(nextDeep.minMessagesWeekly, 40)),
            injectIntoChat: nextDeep.injectIntoChat !== false
          });
        },
        [cfgLearn.deepLearning]
      );

      function switchRosterTab(nextTab) {
        setRosterTab(nextTab);
        setRosterSource('all');
        setRosterLimit(10);
      }

      function saveLearningConfig(msg, overrideRules) {
        var nextRules = overrideRules !== undefined ? overrideRules : (learnForm.afengGroupRules || {});
        props.onSaveConfig(
          {
            learning: {
              enabled: learnForm.enabled,
              groupPrimary: learnForm.groupPrimary,
              learnInPrivate: learnForm.learnInPrivate,
              extractGroupMemories: learnForm.extractGroupMemories,
              autoShieldBots: learnForm.autoShieldBots,
              ignoreBotReplies: learnForm.ignoreBotReplies,
              batchTriggerLines: Math.max(4, Number(learnForm.batchTriggerLines) || 15),
              idleFlushSec: Math.max(15, Number(learnForm.idleFlushSec) || 90),
              minIntervalSec: Math.max(0, Number.isFinite(Number(learnForm.minIntervalSec)) && String(learnForm.minIntervalSec).trim() !== '' ? Number(learnForm.minIntervalSec) : 45),
              autoShieldThreshold: Math.max(40, Number(learnForm.autoShieldThreshold) || 75),
              allowHighHumanlikeAi: learnForm.allowHighHumanlikeAi,
              humanlikePassThreshold: Math.max(55, Math.min(95, Number(learnForm.humanlikePassThreshold) || 75)),
              adaptiveHumanlikeRules: learnForm.adaptiveHumanlikeRules,
              dailyRescanEnabled: learnForm.dailyRescanEnabled,
              dailyRescanWindowDays: Math.max(1, Math.min(30, Math.round(Number(learnForm.dailyRescanWindowDays) || 7))),
              afengDetector: {
                enabled: learnForm.afengEnabled,
                assistantUins: String(learnForm.afengUins || '').split(/[,，\s]+/).map(function (s) { return s.trim(); }).filter(Boolean),
                assistantNames: String(learnForm.afengNames || '').split(/[,，\s]+/).map(function (s) { return s.trim(); }).filter(Boolean),
                minHumanSamples: Math.max(1, Math.min(500, Math.round(Number(learnForm.afengMinSamples) || 50))),
                autoLearnVerifiedHuman: learnForm.afengAutoLearn,
                groupRules: nextRules
              }
            }
          },
          msg || '配置已保存'
        );
      }

      function load() {
        api('/learning/shield').then(function (r) {
          if (r && r.ok) setShield(r);
        });
        api('/learning/stats').then(function (r) {
          if (r && r.ok) setLearnStats(r);
        });
        api('/learning/deep/status').then(function (r) {
          if (r && r.ok) setDeepStatus(r);
        });
      }
      React.useEffect(load, []);

      function saveDeepConfig(msg) {
        setDeepBusy(true);
        api('/learning/deep/config', {
          method: 'POST',
          body: {
            enabled: deepForm.enabled,
            usePro: deepForm.usePro,
            effort: deepForm.effort,
            dailyEnabled: deepForm.dailyEnabled,
            weeklyEnabled: deepForm.weeklyEnabled,
            dailyHour: Math.max(0, Math.min(23, Math.round(Number.isFinite(Number(deepForm.dailyHour)) && String(deepForm.dailyHour).trim() !== '' ? Number(deepForm.dailyHour) : 22))),
            weeklyDay: Math.max(0, Math.min(6, Math.round(Number.isFinite(Number(deepForm.weeklyDay)) && String(deepForm.weeklyDay).trim() !== '' ? Number(deepForm.weeklyDay) : 0))),
            preferOffPeak: deepForm.preferOffPeak,
            minMessagesDaily: Math.max(3, Math.min(500, Math.round(Number(deepForm.minMessagesDaily) || 15))),
            minMessagesWeekly: Math.max(5, Math.min(2000, Math.round(Number(deepForm.minMessagesWeekly) || 40))),
            injectIntoChat: deepForm.injectIntoChat
          }
        })
          .then(function (r) {
            if (r && r.ok) {
              setDeepStatus(r);
              props.toast(msg || '分层深度学习配置已保存', 'ok');
              props.onRefresh();
            } else {
              props.toast((r && r.error) || '保存失败', 'err');
            }
          })
          .finally(function () { setDeepBusy(false); });
      }

      function runDeepNow(period) {
        setDeepBusy(true);
        api('/learning/deep/run', { method: 'POST', body: { period: period, force: true } })
          .then(function (r) {
            setDeepRunOut(r);
            if (r && r.status) setDeepStatus(r.status);
            if (r && r.skipped) {
              props.toast('本次深度学习已跳过：' + (r.reason || '语料不足') + '（已有 ' + (r.count || 0) + ' 条）', 'warn');
            } else if (r && r.ok) {
              var rep = r.report || {};
              props.toast(
                '完成 ' + (period === 'weekly' ? '周度' : '每日') + '深度学习：语料 ' + (rep.corpusCount || 0) +
                  ' 条 · 样本+' + (rep.samplesAdded || 0) + ' · 自检纠偏 ' + ((rep.roboticHabits || []).length) + ' 项',
                'ok'
              );
              load();
              props.onRefresh();
            } else {
              props.toast((r && r.error) || '深度学习失败', 'err');
            }
          })
          .finally(function () { setDeepBusy(false); });
      }

      function act(action, targetUid, extra) {
        api('/learning/shield', {
          method: 'POST',
          body: Object.assign({ action: action, userId: targetUid, reason: reason || undefined }, extra || {})
        }).then(function (r) {
          if (r && r.ok) {
            if (targetUid === uid) {
              setUid('');
              setReason('');
            }
            props.toast('操作完成');
            load();
            props.onRefresh();
          } else {
            props.toast((r && r.error) || '操作失败', 'err');
          }
        });
      }

      function learnSpeakerNow(targetUid, gid, nick) {
        api('/learning/learn-speaker', {
          method: 'POST',
          body: { groupId: gid, userId: targetUid, nickname: nick || '', force: true }
        }).then(function (r) {
          if (r && r.ok && !r.skipped) {
            props.toast('已完成单独学习：样本 ' + r.sampleCount + ' 条 · 黑话+' + r.learned + ' · 表达+' + r.expressionsAdded, 'ok');
            load();
            props.onRefresh();
          } else if (r && r.ok && r.skipped) {
            props.toast('暂未学习（' + (r.reason || '样本不足') + '）', 'warn');
          } else {
            props.toast((r && r.error) || '单独学习失败', 'err');
          }
        });
      }

      var shSt = (shield && shield.stats) || {};
      var allEntries = Array.isArray(shield && shield.entries) ? shield.entries : [];
      var shieldedEntries = allEntries.filter(function (it) {
        return it.status === 'shielded';
      });
      var highHumanlikeEntries = allEntries.filter(function (it) {
        if (it.status !== 'whitelisted') return false;
        return Boolean(it.isHighHumanlike) || String(it.evidence_json || '').indexOf('high_humanlike_ai') >= 0;
      });
      var humanWhitelistEntries = allEntries.filter(function (it) {
        if (it.status !== 'whitelisted') return false;
        var isHl = Boolean(it.isHighHumanlike) || String(it.evidence_json || '').indexOf('high_humanlike_ai') >= 0;
        return !isHl;
      });
      var shieldedTotal = shSt.shieldedCount !== undefined ? shSt.shieldedCount : shieldedEntries.length;
      var suspectedList = Array.isArray(shield && shield.suspected) ? shield.suspected : [];
      var humanlikeProfiles = Array.isArray(shield && shield.humanlikeProfiles) ? shield.humanlikeProfiles : [];
      var normalProfiles = humanlikeProfiles.filter(function (hp) {
        if (hp.status) return hp.status === 'normal';
        return !hp.isShielded && !hp.isWhitelisted && !hp.isSuspected && !hp.hasAiNickHint && hp.llmTier !== 'high_humanlike_ai';
      });
      var aiCandidateProfiles = humanlikeProfiles.filter(function (hp) {
        if (hp.status) return hp.status === 'ai_candidate';
        return !hp.isShielded && !hp.isWhitelisted && !hp.isSuspected && (hp.hasAiNickHint || hp.llmTier === 'high_humanlike_ai');
      });
      var promotedHumanlikeSet = {};
      highHumanlikeEntries.forEach(function (it) {
        promotedHumanlikeSet[String(it.user_id)] = true;
      });
      var combinedHumanlikeList = highHumanlikeEntries
        .map(function (it) { return { _kind: 'entry', entry: it, source: it.source || 'auto' }; })
        .concat(
          aiCandidateProfiles
            .filter(function (hp) { return !promotedHumanlikeSet[String(hp.userId)]; })
            .map(function (hp) { return { _kind: 'candidate', profile: hp, source: 'auto' }; })
        );
      var afengVerdicts = Array.isArray(shield && shield.afengVerdicts) ? shield.afengVerdicts : [];
      var adaptiveRules = (shield && shield.adaptiveRules) || null;
      var dailyRescan = (shield && shield.dailyRescan) || null;
      var learner = (learnStats && learnStats.learner) || {};
      var scopes = Array.isArray(learner.scopes) ? learner.scopes : [];

      var kwClean = String(rosterQuery || '').trim().toLowerCase();
      function matchRosterQuery(fields) {
        if (!kwClean) return true;
        return fields.some(function (f) {
          return String(f || '').toLowerCase().indexOf(kwClean) >= 0;
        });
      }
      var filteredShielded = shieldedEntries.filter(function (it) {
        if (rosterSource !== 'all' && it.source !== rosterSource) return false;
        return matchRosterQuery([it.user_id, it.nickname, it.reason, it.group_id]);
      });
      var filteredHighHumanlike = combinedHumanlikeList.filter(function (wrap) {
        if (rosterSource !== 'all' && wrap.source !== rosterSource) return false;
        if (wrap._kind === 'candidate') {
          var hp = wrap.profile;
          return matchRosterQuery([hp.userId, hp.nickname, hp.llmReason, hp.groupId, hp.afengVerdict]);
        }
        var it = wrap.entry;
        return matchRosterQuery([it.user_id, it.nickname, it.reason, it.group_id]);
      });
      var filteredWhitelist = humanWhitelistEntries.filter(function (it) {
        if (rosterSource !== 'all' && it.source !== rosterSource) return false;
        return matchRosterQuery([it.user_id, it.nickname, it.reason, it.group_id]);
      });
      var filteredSuspected = suspectedList.filter(function (sp) {
        return matchRosterQuery([sp.userId, sp.nickname, sp.groupId, (sp.reasons || []).join(' ')]);
      });
      var filteredNormalProfiles = normalProfiles.filter(function (hp) {
        return matchRosterQuery([hp.userId, hp.nickname, hp.groupId, hp.llmReason, hp.afengVerdict]);
      });
      var filteredProfiles = humanlikeProfiles.filter(function (hp) {
        return matchRosterQuery([hp.userId, hp.nickname, hp.groupId, hp.llmReason, hp.afengVerdict]);
      });
      var filteredAfeng = afengVerdicts.filter(function (av) {
        if (rosterSource !== 'all' && av.verdict !== rosterSource) return false;
        return matchRosterQuery([av.userId, av.nickname, av.groupId, av.rawVerdict, av.action]);
      });

      var deepState = (deepStatus && deepStatus.state) || {};
      var deepReports = Array.isArray(deepStatus && deepStatus.reports) ? deepStatus.reports : [];
      var latestDeepReport = deepReports.length > 0 ? deepReports[0] : null;
      var deepSplit = (deepStatus && deepStatus.modelSplit) || {};

      return h(
        React.Fragment,
        null,
        h(
          Group,
          {
            title: '分层学习引擎（全栈 Flash · 日常总结 + 日/周深度复盘）',
            desc: '默认全栈走 DeepSeek Flash（按场景调节思考深度）：日常群学习/日记走 Flash 非思考高速消化；每天夜间与每周走 Flash 深度思考（可选切 Pro）做多长度语感提纯、去噪声与红蓝自检反哺',
            collapsible: true,
            defaultOpen: false,
            badge: '周期与模型参数',
            extra: h(
              'div',
              { className: 'fc-row-ctrl' },
              h(
                Button,
                {
                  size: 'sm',
                  disabled: deepBusy,
                  onClick: function () { runDeepNow('daily'); }
                },
                deepBusy ? '学习中…' : '立即运行今日深度学习'
              ),
              h(
                Button,
                {
                  tone: 'primary',
                  size: 'sm',
                  disabled: deepBusy,
                  onClick: function () { runDeepNow('weekly'); }
                },
                deepBusy ? '学习中…' : '立即运行本周完整学习'
              )
            )
          },
          h(
            Row,
            { label: '四通路模型分工（实时态）' },
            h(Tag, { tone: 'ok' }, '私聊对话：' + (deepSplit.privateChat || 'deepseek-flash')),
            h(Tag, { tone: 'accent' }, '群聊对话：' + (deepSplit.groupChat || 'deepseek-flash')),
            h(Tag, null, '日常批总结/日记：' + (deepSplit.routineSummary || 'deepseek-flash')),
            h(Tag, { tone: deepForm.usePro ? 'ok' : 'accent' }, '日/周深度复盘：' + (deepSplit.deepLearning || 'deepseek-flash') + ' · ' + deepForm.effort),
            h(State, { tone: deepStatus && deepStatus.isPeakNow ? 'warn' : 'ok', label: deepStatus && deepStatus.isPeakNow ? '当前北京时间峰价（仅手动可立即触发）' : '当前谷价半价时段（适合深度学习）' })
          ),
          h(
            Row,
            { label: '深度学习开关与反哺控制' },
            h('span', { className: 'fc-row-help' }, '总开关'),
            h(Switch, { checked: deepForm.enabled, onChange: function (v) { setDeepForm(Object.assign({}, deepForm, { enabled: v })); } }),
            h('span', { className: 'fc-row-help' }, '深度复盘改用 Pro（默认 Flash）'),
            h(Switch, { checked: deepForm.usePro, onChange: function (v) { setDeepForm(Object.assign({}, deepForm, { usePro: v })); } }),
            h('span', { className: 'fc-row-help' }, '仅谷价自动触发'),
            h(Switch, { checked: deepForm.preferOffPeak, onChange: function (v) { setDeepForm(Object.assign({}, deepForm, { preferOffPeak: v })); } }),
            h('span', { className: 'fc-row-help' }, '每日自动复盘'),
            h(Switch, { checked: deepForm.dailyEnabled, onChange: function (v) { setDeepForm(Object.assign({}, deepForm, { dailyEnabled: v })); } }),
            h('span', { className: 'fc-row-help' }, '每周完整学习'),
            h(Switch, { checked: deepForm.weeklyEnabled, onChange: function (v) { setDeepForm(Object.assign({}, deepForm, { weeklyEnabled: v })); } }),
            h('span', { className: 'fc-row-help' }, '反哺双端对话'),
            h(Switch, { checked: deepForm.injectIntoChat, onChange: function (v) { setDeepForm(Object.assign({}, deepForm, { injectIntoChat: v })); } })
          ),
          h(
            Row,
            {
              label: '思考深度 / 日跑小时 / 周几 / 日&周最少语料阈值',
              help: '日跑小时 0-23（推荐 22 点后谷价）；周几 0=周日 1=周一 .. 6=周六'
            },
            h(Select, {
              value: deepForm.effort,
              options: [
                { value: 'high', label: 'high（推荐）' },
                { value: 'max', label: 'max（最强）' },
                { value: 'medium', label: 'medium' },
                { value: 'low', label: 'low' }
              ],
              onChange: function (v) { setDeepForm(Object.assign({}, deepForm, { effort: v })); }
            }),
            h(Input, {
              value: deepForm.dailyHour,
              mono: true,
              width: '56px',
              onChange: function (v) { setDeepForm(Object.assign({}, deepForm, { dailyHour: v })); }
            }),
            h(Select, {
              value: deepForm.weeklyDay,
              options: [
                { value: '0', label: '周日' },
                { value: '1', label: '周一' },
                { value: '2', label: '周二' },
                { value: '3', label: '周三' },
                { value: '4', label: '周四' },
                { value: '5', label: '周五' },
                { value: '6', label: '周六' }
              ],
              onChange: function (v) { setDeepForm(Object.assign({}, deepForm, { weeklyDay: v })); }
            }),
            h(Input, {
              value: deepForm.minMessagesDaily,
              mono: true,
              width: '64px',
              onChange: function (v) { setDeepForm(Object.assign({}, deepForm, { minMessagesDaily: v })); }
            }),
            h(Input, {
              value: deepForm.minMessagesWeekly,
              mono: true,
              width: '64px',
              onChange: function (v) { setDeepForm(Object.assign({}, deepForm, { minMessagesWeekly: v })); }
            }),
            h(
              Button,
              {
                size: 'sm',
                tone: 'primary',
                disabled: deepBusy,
                onClick: function () { saveDeepConfig('分层深度学习配置已保存'); }
              },
              '保存深度学习配置'
            )
          ),
          h(
            Row,
            { label: '深度复盘积累资产' },
            h(Tag, null, '上次日复盘：' + (deepState.lastDailyAt ? fmtTime(deepState.lastDailyAt) : '尚未运行')),
            h(Tag, null, '上次周复盘：' + (deepState.lastWeeklyAt ? fmtTime(deepState.lastWeeklyAt) + ' (' + (deepState.lastWeeklyKey || '') + ')' : '尚未运行')),
            h(Tag, { tone: 'ok' }, '跨长度精选样本 ' + (deepStatus ? deepStatus.samplesCount : 0) + ' / 24'),
            h(Tag, { tone: 'accent' }, '精炼表达 ' + (deepStatus ? deepStatus.deepExpressionsCount : 0)),
            deepState.lastError && h(Tag, { tone: 'warn' }, '最近告警：' + deepState.lastError)
          ),
          deepStatus && deepStatus.styleGuide &&
            h(
              Row,
              { stack: true, label: '深度学习提纯全局语感总纲' },
              h('div', { className: 'fc-note-box' }, deepStatus.styleGuide)
            ),
          latestDeepReport &&
            h(
              Row,
              { stack: true, label: '最近一次深度复盘与红蓝自检 (' + (latestDeepReport.period === 'weekly' ? '周度' : '每日') + ' · ' + fmtTime(latestDeepReport.at) + ')' },
              h(
                'div',
                { className: 'fc-item' },
                h(
                  'div',
                  { className: 'fc-row-help' },
                  '模型：' + (latestDeepReport.model || 'deepseek-flash') + ' (' + (latestDeepReport.reasoningEffort || 'high') + ')' +
                    ' · 采样群语料 ' + (latestDeepReport.corpusCount || 0) + ' 条' +
                    (latestDeepReport.bucketCounts ? '（短' + (latestDeepReport.bucketCounts.short || 0) + '/中' + (latestDeepReport.bucketCounts.medium || 0) + '/长' + (latestDeepReport.bucketCounts.long || 0) + '）' : '') +
                    ' · 我方自检 ' + (latestDeepReport.ownRepliesCount || 0) + ' 条' +
                    ' · 提纯表达+' + (latestDeepReport.expressionsAdded || 0) + ' / 清理噪声' + (latestDeepReport.prunedExpressions || 0)
                ),
                Array.isArray(latestDeepReport.roboticHabits) && latestDeepReport.roboticHabits.length > 0 &&
                  h(
                    'div',
                    { className: 'fc-row-help', style: { marginTop: '4px' } },
                    '红蓝自检揪出伪人习惯：' + latestDeepReport.roboticHabits.join(' / ')
                  ),
                latestDeepReport.correctionAdvice &&
                  h(
                    'div',
                    { className: 'fc-row-help', style: { marginTop: '4px' } },
                    '纠偏建议：' + latestDeepReport.correctionAdvice
                  )
              )
            ),
          deepRunOut && deepRunOut.skipped &&
            h('div', { className: 'fc-row fc-row-stack' }, h('pre', { className: 'fc-code' }, JSON.stringify(deepRunOut, null, 2)))
        ),
        h(
          Group,
          {
            title: '群聊实时学习进度与批处理提炼',
            desc: '按条数阈值 + 短空闲周期自动调用 Flash 提炼群记忆、群黑话、群风格与说话方式；支持积压流水一键补学',
            extra: h(
              'div',
              { className: 'fc-row-ctrl' },
              h(
                Button,
                {
                  size: 'sm',
                  disabled: learnBusy,
                  onClick: function () {
                    setLearnBusy(true);
                    api('/learning/distill', { method: 'POST', body: {} })
                      .then(function (r) {
                        setDistillOut(r);
                        props.toast(r && r.ok ? '已提炼全部活跃群缓冲' : (r && r.error) || '提炼完成(部分告警)', r && r.ok ? 'ok' : 'warn');
                        load();
                        props.onRefresh();
                      })
                      .finally(function () { setLearnBusy(false); });
                  }
                },
                '立即提炼缓冲'
              ),
              h(
                Button,
                {
                  tone: 'primary',
                  size: 'sm',
                  disabled: learnBusy,
                  onClick: function () {
                    setLearnBusy(true);
                    api('/learning/backfill', { method: 'POST', body: { batchSize: 50 } })
                      .then(function (r) {
                        setDistillOut(r);
                        props.toast(r && r.ok ? '已完成一批历史流水补学' : (r && r.error) || '补学完成(含跳过项)', r && r.ok ? 'ok' : 'warn');
                        load();
                        props.onRefresh();
                      })
                      .finally(function () { setLearnBusy(false); });
                  }
                },
                learnBusy ? '提炼中…' : '全群补学一批 (50条)'
              )
            )
          },
          h(
            Row,
            { label: '学习引擎与总成效' },
            h(State, { tone: learner.llmReady ? 'ok' : 'warn', label: learner.llmReady ? 'Flash 模型提炼已挂载' : '仅规则兜底（需宿主 LLM）' }),
            h(Tag, null, '累计净语料 ' + (learner.observedLines || 0)),
            h(Tag, { tone: 'accent' }, '新记忆 +' + (learner.learnedMemories || 0)),
            h(Tag, { tone: 'accent' }, '新黑话 +' + (learner.learnedTerms || 0)),
            h(Tag, { tone: 'ok' }, '新表达 +' + (learner.learnedExpressions || 0)),
            h(Tag, { tone: 'warn' }, '新识鱼 +' + (learner.detectedBots || 0))
          ),
          h(
            Row,
            { label: '学习开关与触发节奏' },
            h('span', { className: 'fc-row-help' }, '学习总开关'),
            h(Switch, { checked: learnForm.enabled, onChange: function (v) { setLearnForm(Object.assign({}, learnForm, { enabled: v })); } }),
            h('span', { className: 'fc-row-help' }, '群聊优先'),
            h(Switch, { checked: learnForm.groupPrimary, onChange: function (v) { setLearnForm(Object.assign({}, learnForm, { groupPrimary: v })); } }),
            h('span', { className: 'fc-row-help' }, '私聊也学'),
            h(Switch, { checked: learnForm.learnInPrivate, onChange: function (v) { setLearnForm(Object.assign({}, learnForm, { learnInPrivate: v })); } }),
            h('span', { className: 'fc-row-help' }, '抽群记忆原子'),
            h(Switch, { checked: learnForm.extractGroupMemories, onChange: function (v) { setLearnForm(Object.assign({}, learnForm, { extractGroupMemories: v })); } })
          ),
          h(
            Row,
            {
              label: '批触发行数 / 空闲等待(秒) / 冷却(秒)',
              help: '减小批行数或等待秒数可明显加快群聊学习反馈速度'
            },
            h(Input, {
              value: learnForm.batchTriggerLines,
              mono: true,
              width: '80px',
              onChange: function (v) { setLearnForm(Object.assign({}, learnForm, { batchTriggerLines: v })); }
            }),
            h(Input, {
              value: learnForm.idleFlushSec,
              mono: true,
              width: '80px',
              onChange: function (v) { setLearnForm(Object.assign({}, learnForm, { idleFlushSec: v })); }
            }),
            h(Input, {
              value: learnForm.minIntervalSec,
              mono: true,
              width: '80px',
              onChange: function (v) { setLearnForm(Object.assign({}, learnForm, { minIntervalSec: v })); }
            }),
            h(
              Button,
              {
                size: 'sm',
                tone: 'primary',
                onClick: function () {
                  saveLearningConfig('学习参数与节奏已保存');
                }
              },
              '保存学习配置'
            )
          ),
          scopes.length > 0 &&
            h(
              Row,
              { stack: true, label: '各群学习进度 (' + scopes.length + ')' },
              h(
                'div',
                { className: 'fc-list' },
                scopes.map(function (sc) {
                  var pct = Math.min(100, Math.round(((sc.bufferedCount || 0) / Math.max(1, sc.batchTriggerLines || 15)) * 100));
                  return h(
                    'div',
                    { key: sc.scope, className: 'fc-item' },
                    h(
                      'div',
                      { className: 'fc-item-head' },
                      h(
                        'div',
                        { className: 'fc-row-ctrl' },
                        h('strong', null, sc.groupId ? '群 ' + sc.groupId : sc.scope),
                        h(Tag, { tone: 'accent' }, '缓冲 ' + sc.bufferedCount + '/' + sc.batchTriggerLines),
                        h(Tag, { tone: sc.unlearnedEvents > 0 ? 'warn' : 'ok' }, '待补学历史 ' + sc.unlearnedEvents + '/' + sc.totalEvents),
                        h(Tag, null, '群记忆 ' + sc.memoryCount + ' · 梗 ' + sc.termCount + ' · 表达 ' + sc.expressionCount)
                      ),
                      h(
                        'div',
                        { className: 'fc-row-ctrl' },
                        sc.bufferedCount > 0 &&
                          h(
                            Button,
                            {
                              size: 'sm',
                              disabled: learnBusy || sc.running,
                              onClick: function () {
                                setLearnBusy(true);
                                api('/learning/distill', { method: 'POST', body: { scope: sc.scope } })
                                  .then(function (r) {
                                    setDistillOut(r);
                                    props.toast(r && r.ok ? '本群缓冲提炼完成' : (r && r.error) || '提炼未成功', r && r.ok ? 'ok' : 'warn');
                                    load();
                                    props.onRefresh();
                                  })
                                  .finally(function () { setLearnBusy(false); });
                              }
                            },
                            '提炼缓冲'
                          ),
                        sc.unlearnedEvents > 0 &&
                          sc.groupId &&
                          h(
                            Button,
                            {
                              size: 'sm',
                              tone: 'primary',
                              disabled: learnBusy || sc.running,
                              onClick: function () {
                                setLearnBusy(true);
                                api('/learning/backfill', { method: 'POST', body: { groupId: sc.groupId, batchSize: 50, maxBatches: 1 } })
                                  .then(function (r) {
                                    setDistillOut(r);
                                    props.toast(r && r.ok ? '已补学群 ' + sc.groupId + ' 一批(50条)' : (r && r.error) || '补学未成功', r && r.ok ? 'ok' : 'warn');
                                    load();
                                    props.onRefresh();
                                  })
                                  .finally(function () { setLearnBusy(false); });
                              }
                            },
                            '补学50条'
                          ),
                        sc.unlearnedEvents > 50 &&
                          sc.groupId &&
                          h(
                            Button,
                            {
                              size: 'sm',
                              disabled: learnBusy || sc.running,
                              onClick: function () {
                                setLearnBusy(true);
                                api('/learning/backfill', { method: 'POST', body: { groupId: sc.groupId, batchSize: 50, maxBatches: 5 } })
                                  .then(function (r) {
                                    setDistillOut(r);
                                    props.toast(r && r.ok ? '已追平群 ' + sc.groupId + ' 最多 5 批历史' : (r && r.error) || '追平未成功', r && r.ok ? 'ok' : 'warn');
                                    load();
                                    props.onRefresh();
                                  })
                                  .finally(function () { setLearnBusy(false); });
                              }
                            },
                            '追平5批'
                          )
                      )
                    ),
                    h('div', { className: 'fc-bar-track', style: { margin: '4px 0' } }, h('div', { className: 'fc-bar-fill', 'data-tone': 'ok', style: { width: pct + '%' } })),
                    h(
                      'div',
                      { className: 'fc-row-help' },
                      '最近提炼：' + (sc.lastDistillAt ? fmtTime(sc.lastDistillAt) : '尚未提炼') +
                        (sc.style ? ' · 聊风：「' + sc.style + '」' : '') +
                        (sc.lastError ? ' · ⚠️ ' + sc.lastError : '')
                    )
                  );
                })
              )
            ),
          distillOut &&
            h('div', { className: 'fc-row fc-row-stack' }, h('pre', { className: 'fc-code' }, JSON.stringify(distillOut, null, 2)))
        ),
        h(
          Group,
          {
            title: '「其他鱼」防污染与屏蔽名单',
            desc: '基于真实发言拟人度与按群判别助手分层管控：自动识别默认只隔离语料学习与主动插话、不吞掉真人直接 @，仅手动拉黑/官方 Bot/硬故障号才阻断 @ 回复',
            collapsible: true,
            defaultOpen: false,
            badge: '防污染规则与分类名单',
            extra: h(
              'div',
              { className: 'fc-row-ctrl' },
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () {
                    saveLearningConfig('防污染与按群判别助手配置已保存');
                  }
                },
                '保存防污染配置'
              ),
              h(
                Button,
                {
                  size: 'sm',
                  tone: 'primary',
                  disabled: learnBusy,
                  onClick: function () {
                    setLearnBusy(true);
                    api('/learning/shield/scan', {
                      method: 'POST',
                      body: {
                        limit: 1500,
                        reevaluateAuto: true,
                        reevaluateWhitelisted: true,
                        reevaluateShielded: true,
                        reevaluateManual: true
                      }
                    })
                      .then(function (r) {
                        if (r && r.ok) {
                          props.toast(
                            '双向重扫 ' + r.scanned + ' 条：新增屏蔽 ' + (r.newlyShielded || 0) +
                              (r.downgradedFromWhitelist > 0 ? '，撤销旧放行 ' + r.downgradedFromWhitelist : '') +
                              (r.rehabilitated > 0 ? '，改善解封 ' + r.rehabilitated : '') +
                              '，疑似观察 ' + (r.suspectedCount || 0),
                            'ok'
                          );
                          load();
                          props.onRefresh();
                        } else {
                          props.toast((r && r.error) || '扫描失败', 'err');
                        }
                      })
                      .finally(function () { setLearnBusy(false); });
                  }
                },
                learnBusy ? '重扫中…' : '全量重扫历史（含放行/屏蔽）'
              )
            )
          },
          h(
            'div',
            { className: 'fc-mini-kpis' },
            h(
              'button',
              {
                type: 'button',
                className: 'fc-mini-kpi',
                'data-tone': 'warn',
                'data-active': rosterTab === 'shielded' ? 'true' : 'false',
                onClick: function () { switchRosterTab('shielded'); }
              },
              h('span', { className: 'fc-mini-kpi-label' }, '已屏蔽其它鱼'),
              h('span', { className: 'fc-mini-kpi-val' }, String(shieldedTotal)),
              h('span', { className: 'fc-mini-kpi-sub' }, '自动 ' + (shSt.autoShielded || 0) + ' · 手动 ' + (shSt.manualShielded || 0))
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fc-mini-kpi',
                'data-tone': 'accent',
                'data-active': rosterTab === 'suspected' ? 'true' : 'false',
                onClick: function () { switchRosterTab('suspected'); }
              },
              h('span', { className: 'fc-mini-kpi-label' }, '疑似观察中'),
              h('span', { className: 'fc-mini-kpi-val' }, String(suspectedList.length)),
              h('span', { className: 'fc-mini-kpi-sub' }, '待复核/样本累计')
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fc-mini-kpi',
                'data-tone': 'ok',
                'data-active': rosterTab === 'humanlike' ? 'true' : 'false',
                onClick: function () { switchRosterTab('humanlike'); }
              },
              h('span', { className: 'fc-mini-kpi-label' }, '高拟人AI'),
              h('span', { className: 'fc-mini-kpi-val' }, String(combinedHumanlikeList.length)),
              h('span', { className: 'fc-mini-kpi-sub' }, '已放行 ' + highHumanlikeEntries.length + ' · 候选观测 ' + aiCandidateProfiles.length)
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fc-mini-kpi',
                'data-tone': 'ok',
                'data-active': rosterTab === 'whitelist' ? 'true' : 'false',
                onClick: function () { switchRosterTab('whitelist'); }
              },
              h('span', { className: 'fc-mini-kpi-label' }, '真人白名单'),
              h('span', { className: 'fc-mini-kpi-val' }, String(humanWhitelistEntries.length)),
              h('span', { className: 'fc-mini-kpi-sub' }, '高可信人工/助手认证放行')
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fc-mini-kpi',
                'data-tone': 'ok',
                'data-active': rosterTab === 'normal' ? 'true' : 'false',
                onClick: function () { switchRosterTab('normal'); }
              },
              h('span', { className: 'fc-mini-kpi-label' }, '正常群友(参与学习)'),
              h('span', { className: 'fc-mini-kpi-val' }, String(normalProfiles.length)),
              h('span', { className: 'fc-mini-kpi-sub' }, '纯真人未入白 · 观测共 ' + humanlikeProfiles.length + ' 人')
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fc-mini-kpi',
                'data-tone': 'accent',
                'data-active': rosterTab === 'afeng' ? 'true' : 'false',
                onClick: function () { switchRosterTab('afeng'); }
              },
              h('span', { className: 'fc-mini-kpi-label' }, '判别助手裁决 / 拦截'),
              h('span', { className: 'fc-mini-kpi-val' }, String(afengVerdicts.length)),
              h('span', { className: 'fc-mini-kpi-sub' }, '拦Bot ' + (shSt.blockedBotMessages || 0) + ' · 脏语 ' + (shSt.blockedSlopLines || 0))
            )
          ),
          h(
            Row,
            {
              stack: true,
              label: '拟人度判定与防污染策略',
              help: '不因昵称含 GLM/GPT/主人 等字样一刀切屏蔽，基于真实发言拟人度放行高拟人 AI 并随群学习持续演化'
            },
            h(
              'div',
              { className: 'fc-ctrl-grid' },
              h(
                'div',
                { className: 'fc-ctrl-tile' },
                h('span', { className: 'fc-ctrl-tile-label' }, '自动识别低质 Bot'),
                h(Switch, { checked: learnForm.autoShieldBots, onChange: function (v) { setLearnForm(Object.assign({}, learnForm, { autoShieldBots: v })); } })
              ),
              h(
                'div',
                { className: 'fc-ctrl-tile' },
                h('span', { className: 'fc-ctrl-tile-label' }, '放行高拟人 AI 模型'),
                h(Switch, { checked: learnForm.allowHighHumanlikeAi, onChange: function (v) { setLearnForm(Object.assign({}, learnForm, { allowHighHumanlikeAi: v })); } })
              ),
              h(
                'div',
                { className: 'fc-ctrl-tile' },
                h('span', { className: 'fc-ctrl-tile-label' }, '拟人规则随学习进化'),
                h(Switch, { checked: learnForm.adaptiveHumanlikeRules, onChange: function (v) { setLearnForm(Object.assign({}, learnForm, { adaptiveHumanlikeRules: v })); } })
              ),
              h(
                'div',
                { className: 'fc-ctrl-tile' },
                h('span', { className: 'fc-ctrl-tile-label' }, '隔离屏蔽账号主动接话'),
                h(Switch, { checked: learnForm.ignoreBotReplies, onChange: function (v) { setLearnForm(Object.assign({}, learnForm, { ignoreBotReplies: v })); } })
              ),
              h(
                'div',
                { className: 'fc-ctrl-tile' },
                h('span', { className: 'fc-ctrl-tile-label' }, '自动屏蔽嫌疑分阈值'),
                h(Input, {
                  value: learnForm.autoShieldThreshold,
                  mono: true,
                  width: '72px',
                  onChange: function (v) { setLearnForm(Object.assign({}, learnForm, { autoShieldThreshold: v })); }
                })
              ),
              h(
                'div',
                { className: 'fc-ctrl-tile' },
                h('span', { className: 'fc-ctrl-tile-label' }, '高拟人 AI 放行门槛'),
                h(Input, {
                  value: learnForm.humanlikePassThreshold,
                  mono: true,
                  width: '72px',
                  onChange: function (v) { setLearnForm(Object.assign({}, learnForm, { humanlikePassThreshold: v })); }
                })
              ),
              h(
                'div',
                { className: 'fc-ctrl-tile' },
                h('span', { className: 'fc-ctrl-tile-label' }, '每日自动重扫历史'),
                h(Switch, { checked: learnForm.dailyRescanEnabled, onChange: function (v) { setLearnForm(Object.assign({}, learnForm, { dailyRescanEnabled: v })); } })
              ),
              h(
                'div',
                { className: 'fc-ctrl-tile' },
                h('span', { className: 'fc-ctrl-tile-label' }, '重扫回看天数'),
                h(Input, {
                  value: learnForm.dailyRescanWindowDays,
                  mono: true,
                  width: '72px',
                  onChange: function (v) { setLearnForm(Object.assign({}, learnForm, { dailyRescanWindowDays: v })); }
                })
              )
            )
          ),
          h(
            Row,
            {
              stack: true,
              label: '第三方 AI 判别助手联动（支持按群自定义）',
              help: '全局默认可留空（不硬编码任何群机器人）。查分仅作参考分层：判定 human 且采样量>=下限时放行并单独学习；suspect/select AI 放入疑似观察；直判 AI 隔离语料学习与主动插话（软自动屏蔽默认不吞掉直接 @，需人工拉黑才彻底拒回）'
            },
            h(
              'div',
              { className: 'fc-ctrl-grid' },
              h(
                'div',
                { className: 'fc-ctrl-tile' },
                h('span', { className: 'fc-ctrl-tile-label' }, '全局默认启用'),
                h(Switch, { checked: learnForm.afengEnabled, onChange: function (v) { setLearnForm(Object.assign({}, learnForm, { afengEnabled: v })); } })
              ),
              h(
                'div',
                { className: 'fc-ctrl-tile' },
                h('span', { className: 'fc-ctrl-tile-label' }, 'human 放行后单独学习'),
                h(Switch, { checked: learnForm.afengAutoLearn, onChange: function (v) { setLearnForm(Object.assign({}, learnForm, { afengAutoLearn: v })); } })
              ),
              h(
                'div',
                { className: 'fc-ctrl-tile' },
                h('span', { className: 'fc-ctrl-tile-label' }, '全局默认助手 QQ'),
                h(Input, {
                  value: learnForm.afengUins,
                  mono: true,
                  width: '170px',
                  placeholder: '可选，逗号分隔（留空按群自配）',
                  onChange: function (v) { setLearnForm(Object.assign({}, learnForm, { afengUins: v })); }
                })
              ),
              h(
                'div',
                { className: 'fc-ctrl-tile' },
                h('span', { className: 'fc-ctrl-tile-label' }, '全局默认助手昵称'),
                h(Input, {
                  value: learnForm.afengNames,
                  width: '170px',
                  placeholder: '可选，逗号分隔（默认留空）',
                  onChange: function (v) { setLearnForm(Object.assign({}, learnForm, { afengNames: v })); }
                })
              ),
              h(
                'div',
                { className: 'fc-ctrl-tile' },
                h('span', { className: 'fc-ctrl-tile-label' }, 'human 最小采样数'),
                h(Input, {
                  value: learnForm.afengMinSamples,
                  mono: true,
                  width: '72px',
                  onChange: function (v) { setLearnForm(Object.assign({}, learnForm, { afengMinSamples: v })); }
                })
              )
            ),
            h(
              'div',
              { className: 'fc-step-box', style: { marginTop: '8px' } },
              h('div', { className: 'fc-row-label', style: { marginBottom: '6px' } }, '按群自定义规则（覆盖全局默认）'),
              scopes.filter(function (s) { return s.groupId; }).length > 0 &&
                h(
                  'div',
                  { className: 'fc-row-ctrl', style: { flexWrap: 'wrap', marginBottom: '6px' } },
                  h('span', { className: 'fc-row-help' }, '已知群快选：'),
                  scopes.filter(function (s) { return s.groupId; }).slice(0, 12).map(function (s) {
                    var existingRule = (learnForm.afengGroupRules || {})[s.groupId];
                    return h(
                      Button,
                      {
                        key: 'rg-pick-' + s.groupId,
                        size: 'sm',
                        tone: existingRule ? 'primary' : undefined,
                        onClick: function () {
                          setRuleGid(s.groupId);
                          if (existingRule) {
                            setRuleEnabled(existingRule.enabled !== false);
                            setRuleUins((existingRule.assistantUins || []).join(','));
                            setRuleNames((existingRule.assistantNames || []).join(','));
                            setRuleMinSamples(String(valueOr(valueOr(existingRule.minHumanSamples, learnForm.afengMinSamples), 50)));
                          } else {
                            setRuleEnabled(true);
                            setRuleUins('');
                            setRuleNames('');
                            setRuleMinSamples(String(learnForm.afengMinSamples || 50));
                          }
                        }
                      },
                      '群 ' + s.groupId + (existingRule ? ' ✓' : '')
                    );
                  })
                ),
              h(
                'div',
                { className: 'fc-row-ctrl', style: { flexWrap: 'wrap', gap: '6px', marginBottom: '6px' } },
                h(Input, { value: ruleGid, mono: true, width: '115px', placeholder: '群号', onChange: setRuleGid }),
                h(Input, { value: ruleUins, mono: true, width: '150px', placeholder: '该群助手 QQ(逗号隔开)', onChange: setRuleUins }),
                h(Input, { value: ruleNames, width: '130px', placeholder: '该群助手昵称(可选)', onChange: setRuleNames }),
                h(Input, { value: ruleMinSamples, mono: true, width: '64px', placeholder: '采样', onChange: setRuleMinSamples }),
                h(
                  'div',
                  { className: 'fc-row-ctrl' },
                  h('span', { className: 'fc-row-help' }, '本群启用'),
                  h(Switch, { checked: ruleEnabled, onChange: setRuleEnabled })
                ),
                h(
                  Button,
                  {
                    size: 'sm',
                    tone: 'primary',
                    onClick: function () {
                      var gClean = String(ruleGid || '').trim();
                      if (!/^\d{5,13}$/.test(gClean)) {
                        props.toast('请输入 5-13 位有效群号', 'warn');
                        return;
                      }
                      var nextRules = Object.assign({}, learnForm.afengGroupRules || {});
                      nextRules[gClean] = {
                        enabled: Boolean(ruleEnabled),
                        assistantUins: String(ruleUins || '').split(/[,，\s]+/).map(function (x) { return x.trim(); }).filter(function (x) { return /^\d{5,13}$/.test(x); }),
                        assistantNames: String(ruleNames || '').split(/[,，\s]+/).map(function (x) { return x.trim(); }).filter(Boolean),
                        minHumanSamples: Math.max(1, Math.min(500, Math.round(Number(ruleMinSamples) || 50))),
                        autoLearnVerifiedHuman: learnForm.afengAutoLearn
                      };
                      setLearnForm(Object.assign({}, learnForm, { afengGroupRules: nextRules }));
                      saveLearningConfig('已保存群 ' + gClean + ' 的自定义判别助手规则', nextRules);
                    }
                  },
                  '添加/更新群规则'
                )
              ),
              Object.keys(learnForm.afengGroupRules || {}).length > 0 &&
                h(
                  'div',
                  { className: 'fc-list' },
                  Object.keys(learnForm.afengGroupRules).map(function (gk) {
                    var r = learnForm.afengGroupRules[gk] || {};
                    return h(
                      'div',
                      { key: 'gr-' + gk, className: 'fc-item' },
                      h(
                        'div',
                        { className: 'fc-item-head' },
                        h(
                          'div',
                          { className: 'fc-row-ctrl' },
                          h('strong', { className: 'fc-mono' }, '群 ' + gk),
                          h(Tag, { tone: r.enabled === false ? 'warn' : 'ok' }, r.enabled === false ? '已停用' : '已启用'),
                          (r.assistantUins && r.assistantUins.length) ? h(Tag, null, 'QQ: ' + r.assistantUins.join(',')) : null,
                          (r.assistantNames && r.assistantNames.length) ? h(Tag, null, '昵称: ' + r.assistantNames.join(',')) : null,
                          h(Tag, null, '采样 >= ' + (valueOr(r.minHumanSamples, 50)))
                        ),
                        h(
                          Button,
                          {
                            size: 'sm',
                            tone: 'danger',
                            onClick: function () {
                              var nextRules = Object.assign({}, learnForm.afengGroupRules || {});
                              delete nextRules[gk];
                              setLearnForm(Object.assign({}, learnForm, { afengGroupRules: nextRules }));
                              saveLearningConfig('已删除群 ' + gk + ' 的自定义规则', nextRules);
                            }
                          },
                          '删除'
                        )
                      )
                    );
                  })
                )
            )
          ),
          dailyRescan &&
            h(
              Row,
              { stack: true },
              h(
                StepCapsule,
                {
                  title: '每日动态重扫历史记录',
                  badge: (dailyRescan.trigger === 'daily' ? '每日自动' : '手动全量') + ' · ' + (dailyRescan.ranAt ? fmtTime(dailyRescan.ranAt) : dailyRescan.dateKey || '')
                },
                h(
                  'div',
                  { className: 'fc-row-ctrl', style: { flexWrap: 'wrap', marginBottom: (dailyRescan.changes && dailyRescan.changes.length) ? '6px' : '0' } },
                  h(Tag, null, '复核放行 ' + (dailyRescan.checkedWhitelisted || 0)),
                  h(Tag, null, '复核屏蔽 ' + (dailyRescan.checkedShielded || 0)),
                  h(Tag, { tone: (dailyRescan.downgradedFromWhitelist || 0) > 0 ? 'warn' : 'ok' }, '撤销旧放行 ' + (dailyRescan.downgradedFromWhitelist || 0)),
                  h(Tag, { tone: (dailyRescan.rehabilitated || 0) > 0 ? 'ok' : '' }, '改善解封 ' + (dailyRescan.rehabilitated || 0)),
                  h(Tag, { tone: (dailyRescan.newlyShielded || 0) > 0 ? 'warn' : '' }, '新增屏蔽 ' + (dailyRescan.newlyShielded || 0))
                ),
                (dailyRescan.rehabilitated || 0) > 0 &&
                  h(
                    'div',
                    { className: 'fc-row-help', style: { marginBottom: '4px' } },
                    '说明：已将 ' + dailyRescan.rehabilitated + ' 名此前误屏蔽的账号解除屏蔽并按身份归入「正常群友」或「高拟人AI」候选（历史画像与发言记录完整保留）。'
                  ),
                Array.isArray(dailyRescan.changes) && dailyRescan.changes.length > 0 &&
                  h(
                    'div',
                    { className: 'fc-row-help' },
                    dailyRescan.changes.slice(0, 6).map(function (ch) {
                      return (ch.nickname || ch.userId) + '(' + ch.from + '→' + ch.to + ', 拟人分 ' + (valueOr(ch.humanlikeScore, '-')) + ')';
                    }).join(' ｜ ')
                  )
              )
            ),
          adaptiveRules &&
            h(
              Row,
              { stack: true },
              h(
                StepCapsule,
                {
                  title: '拟人判定规则自适应演进明细',
                  badge: 'v' + adaptiveRules.version + ' · 群学习 ' + adaptiveRules.learningRounds + ' 轮 · 纠偏 ' + adaptiveRules.feedbackCount + ' 次'
                },
                h(
                  'div',
                  { className: 'fc-row-ctrl', style: { flexWrap: 'wrap' } },
                  h(Tag, null, '模板倍率 ' + ((adaptiveRules.weights && adaptiveRules.weights.slopMultiplier) || 1)),
                  h(Tag, null, '八股倍率 ' + ((adaptiveRules.weights && adaptiveRules.weights.fishStyleMultiplier) || 1)),
                  h(Tag, { tone: 'ok' }, '口语加权 ' + ((adaptiveRules.weights && adaptiveRules.weights.humanCueBonus) || 1)),
                  Object.keys(adaptiveRules.relaxedStyleMarks || {}).map(function (k) {
                    return h(Tag, { key: 'rel-' + k, tone: 'ok' }, '已放宽:' + k + ' ×' + adaptiveRules.relaxedStyleMarks[k]);
                  }),
                  (adaptiveRules.learnedHumanCues || []).slice(0, 10).map(function (c) {
                    return h(Tag, { key: 'hum-' + c, tone: 'ok' }, '+自然:' + c);
                  }),
                  (adaptiveRules.learnedRoboticCues || []).slice(0, 8).map(function (c) {
                    return h(Tag, { key: 'rob-' + c, tone: 'warn' }, '-套话:' + c);
                  })
                )
              )
            ),
          h(
            Row,
            { stack: true, label: '手动处置（屏蔽 / 高拟人AI放行 / 真人白名单 / 解封）' },
            h(
              'div',
              { className: 'fc-row-ctrl', style: { width: '100%' } },
              h(Input, { value: uid, mono: true, width: '165px', placeholder: '输入对方 QQ 号', onChange: setUid }),
              h(Input, { value: reason, width: '210px', placeholder: '原因/备注（可选）', onChange: setReason }),
              h(
                Button,
                {
                  tone: 'danger',
                  size: 'sm',
                  onClick: function () { act('shield', uid); }
                },
                '屏蔽该鱼'
              ),
              h(
                Button,
                {
                  tone: 'primary',
                  size: 'sm',
                  onClick: function () { act('allow_humanlike', uid); }
                },
                '放行高拟人AI'
              ),
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () { act('whitelist', uid); }
                },
                '认人为真人白名单'
              ),
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () { act('unshield', uid); }
                },
                '解除屏蔽'
              )
            )
          ),
          h(
            Row,
            { stack: true, label: '分类名单检视' },
            h(
              'div',
              { className: 'fc-toolbar' },
              h(Seg, {
                value: rosterTab,
                options: [
                  { value: 'shielded', label: '已屏蔽 (' + shieldedEntries.length + ')' },
                  { value: 'normal', label: '正常群友 (' + normalProfiles.length + ')' },
                  { value: 'suspected', label: '疑似观察 (' + suspectedList.length + ')' },
                  { value: 'humanlike', label: '高拟人AI (' + combinedHumanlikeList.length + ')' },
                  { value: 'whitelist', label: '真人白名单 (' + humanWhitelistEntries.length + ')' },
                  { value: 'profiles', label: '全部已观测 (' + humanlikeProfiles.length + ')' },
                  { value: 'afeng', label: '判别助手裁决 (' + afengVerdicts.length + ')' }
                ],
                onChange: switchRosterTab
              }),
              h(
                'div',
                { className: 'fc-row-ctrl' },
                h(Input, {
                  value: rosterQuery,
                  width: '190px',
                  placeholder: '搜 QQ / 昵称 / 备注 / 群…',
                  onChange: function (v) {
                    setRosterQuery(v);
                    setRosterLimit(10);
                  }
                }),
                (rosterTab === 'shielded' || rosterTab === 'humanlike' || rosterTab === 'whitelist') &&
                  h(Select, {
                    value: rosterSource,
                    width: '108px',
                    options: [
                      { value: 'all', label: '全部来源' },
                      { value: 'auto', label: '自动判定' },
                      { value: 'manual', label: '人工操作' }
                    ],
                    onChange: function (v) {
                      setRosterSource(v);
                      setRosterLimit(10);
                    }
                  }),
                rosterTab === 'afeng' &&
                  h(Select, {
                    value: rosterSource,
                    width: '112px',
                    options: [
                      { value: 'all', label: '全部结论' },
                      { value: 'human', label: '仅 human' },
                      { value: 'suspect_ai', label: '仅疑似AI' },
                      { value: 'ai', label: '仅直判AI' }
                    ],
                    onChange: function (v) {
                      setRosterSource(v);
                      setRosterLimit(10);
                    }
                  })
              )
            ),
            (function () {
              if (rosterTab === 'suspected') {
                if (filteredSuspected.length === 0) {
                  return h('div', { className: 'fc-empty' }, suspectedList.length ? '没有匹配的疑似观察记录' : '当前暂无疑似观察对象');
                }
                var visibleSuspected = filteredSuspected.slice(0, rosterLimit);
                return h(
                  React.Fragment,
                  null,
                  h(
                    'div',
                    { className: 'fc-list' },
                    visibleSuspected.map(function (sp) {
                      return h(
                        'div',
                        { key: 'sp-' + sp.userId, className: 'fc-item' },
                        h(
                          'div',
                          { className: 'fc-item-head' },
                          h(
                            'div',
                            { className: 'fc-row-ctrl' },
                            h('strong', { className: 'fc-mono' }, sp.userId),
                            sp.nickname ? h('span', null, sp.nickname) : null,
                            h(Tag, { tone: 'accent' }, '嫌疑分 ' + sp.score + ' / ' + sp.threshold),
                            sp.humanlikeScore !== null && sp.humanlikeScore !== undefined
                              ? h(Tag, { tone: sp.humanlikeScore >= 72 ? 'ok' : 'default' }, '拟人分 ' + sp.humanlikeScore)
                              : null,
                            sp.afengVerdict === 'suspect_ai' ? h(Tag, { tone: 'warn' }, '助手标疑') : null,
                            sp.groupId ? h(Tag, null, '群 ' + sp.groupId) : null
                          ),
                          h(
                            'div',
                            { className: 'fc-row-ctrl' },
                            h(
                              Button,
                              {
                                tone: 'danger',
                                size: 'sm',
                                onClick: function () {
                                  act('shield', sp.userId, {
                                    nickname: sp.nickname || '',
                                    groupId: sp.groupId || '',
                                    reason: (sp.reasons && sp.reasons.join('；')) || '怀疑为低质鱼，人工确认屏蔽'
                                  });
                                }
                              },
                              '立即屏蔽'
                            ),
                            h(
                              Button,
                              {
                                tone: 'primary',
                                size: 'sm',
                                onClick: function () {
                                  act('allow_humanlike', sp.userId, { nickname: sp.nickname || '', groupId: sp.groupId || '' });
                                }
                              },
                              '高拟人AI放行'
                            ),
                            h(
                              Button,
                              {
                                size: 'sm',
                                onClick: function () {
                                  act('whitelist', sp.userId, { nickname: sp.nickname || '', reason: '从疑似观察确认为真人' });
                                }
                              },
                              '认人为真人'
                            )
                          )
                        ),
                        h('div', { className: 'fc-row-help' }, (sp.reasons && sp.reasons.join('；')) || '累计疑似特征')
                      );
                    })
                  ),
                  filteredSuspected.length > 10 &&
                    h(
                      'div',
                      { className: 'fc-load-more' },
                      filteredSuspected.length > rosterLimit
                        ? h(Button, { size: 'sm', onClick: function () { setRosterLimit(rosterLimit + 15); } }, '展开更多（剩余 ' + (filteredSuspected.length - rosterLimit) + ' 条）')
                        : h(Button, { size: 'sm', onClick: function () { setRosterLimit(10); } }, '收起为前 10 条')
                    )
                );
              }

              if (rosterTab === 'profiles' || rosterTab === 'normal') {
                var profList = rosterTab === 'normal' ? filteredNormalProfiles : filteredProfiles;
                if (profList.length === 0) {
                  return h('div', { className: 'fc-empty' }, rosterTab === 'normal' ? '暂无普通正常群友记录' : (humanlikeProfiles.length ? '没有匹配的拟人度画像' : '暂无说话拟人度画像'));
                }
                var visibleProfiles = profList.slice(0, rosterLimit);
                return h(
                  React.Fragment,
                  null,
                  h(
                    'div',
                    { className: 'fc-list' },
                    visibleProfiles.map(function (hp) {
                      return h(
                        'div',
                        { key: 'hp-' + hp.userId, className: 'fc-item' },
                        h(
                          'div',
                          { className: 'fc-item-head' },
                          h(
                            'div',
                            { className: 'fc-row-ctrl' },
                            h('strong', { className: 'fc-mono' }, hp.userId),
                            hp.nickname ? h('span', null, hp.nickname) : null,
                            h(Tag, { tone: hp.humanlikeScore >= 72 ? 'ok' : (hp.humanlikeScore >= 50 ? 'accent' : 'warn') }, '拟人分 ' + hp.humanlikeScore),
                            hp.status === 'normal' ? h(Tag, { tone: 'ok' }, '正常参与学习') : null,
                            hp.status === 'ai_candidate' ? h(Tag, { tone: 'accent' }, '高拟人AI·观测中') : null,
                            hp.status === 'suspected' ? h(Tag, { tone: 'warn' }, '疑似观察中') : null,
                            hp.isShielded ? h(Tag, { tone: 'warn' }, '已屏蔽') : null,
                            hp.isHighHumanlike ? h(Tag, { tone: 'ok' }, '高拟人放行') : null,
                            hp.hasAiNickHint ? h(Tag, { tone: 'accent' }, '含AI/主人昵称') : null,
                            hp.afengVerdict ? h(Tag, { tone: 'accent' }, '助手:' + hp.afengVerdict) : null,
                            h(Tag, null, '样本 ' + hp.msgCount + ' 条')
                          ),
                          h(
                            'div',
                            { className: 'fc-row-ctrl' },
                            !hp.isHighHumanlike &&
                              h(
                                Button,
                                {
                                  tone: 'primary',
                                  size: 'sm',
                                  onClick: function () {
                                    act('allow_humanlike', hp.userId, { nickname: hp.nickname || '', groupId: hp.groupId || '' });
                                  }
                                },
                                '放行高拟人AI'
                              ),
                            !hp.isWhitelisted &&
                              h(
                                Button,
                                {
                                  size: 'sm',
                                  onClick: function () {
                                    act('whitelist', hp.userId, { nickname: hp.nickname || '', groupId: hp.groupId || '', reason: '确认为真人白名单' });
                                  }
                                },
                                '认人为真人'
                              ),
                            !hp.isShielded &&
                              h(
                                Button,
                                {
                                  tone: 'danger',
                                  size: 'sm',
                                  onClick: function () {
                                    act('shield', hp.userId, { nickname: hp.nickname || '', groupId: hp.groupId || '' });
                                  }
                                },
                                '屏蔽'
                              )
                          )
                        ),
                        hp.llmReason ? h('div', { className: 'fc-row-help' }, '模型评估：' + hp.llmReason + (hp.groupId ? ' · 群 ' + hp.groupId : '')) : (hp.groupId ? h('div', { className: 'fc-row-help' }, '群 ' + hp.groupId) : null)
                      );
                    })
                  ),
                  profList.length > 10 &&
                    h(
                      'div',
                      { className: 'fc-load-more' },
                      profList.length > rosterLimit
                        ? h(Button, { size: 'sm', onClick: function () { setRosterLimit(rosterLimit + 15); } }, '展开更多（剩余 ' + (profList.length - rosterLimit) + ' 条）')
                        : h(Button, { size: 'sm', onClick: function () { setRosterLimit(10); } }, '收起为前 10 条')
                    )
                );
              }

              if (rosterTab === 'afeng') {
                if (filteredAfeng.length === 0) {
                  return h('div', { className: 'fc-empty' }, afengVerdicts.length ? '没有匹配的第三方判别助手记录' : '暂无第三方判别助手鉴定记录');
                }
                var visibleAfeng = filteredAfeng.slice(0, rosterLimit);
                return h(
                  React.Fragment,
                  null,
                  h(
                    'div',
                    { className: 'fc-list' },
                    visibleAfeng.map(function (av, idx) {
                      var tagTone = av.verdict === 'human' ? 'ok' : (av.verdict === 'ai' ? 'warn' : 'accent');
                      var actionLabel = av.action === 'whitelisted_and_learn'
                        ? 'human 放行+单独学习'
                        : (av.action === 'shielded'
                          ? '直判 AI 屏蔽'
                          : (av.action === 'marked_suspected'
                            ? '疑似观察'
                            : (av.action === 'human_below_sample_threshold' ? '采样不足暂不放行' : av.action)));
                      return h(
                        'div',
                        { key: 'af-' + av.userId + '-' + idx, className: 'fc-item' },
                        h(
                          'div',
                          { className: 'fc-item-head' },
                          h(
                            'div',
                            { className: 'fc-row-ctrl' },
                            h('strong', { className: 'fc-mono' }, av.userId),
                            av.nickname ? h('span', null, av.nickname) : null,
                            h(Tag, { tone: tagTone }, '鉴定: ' + (av.rawVerdict || av.verdict)),
                            h(Tag, { tone: tagTone }, actionLabel),
                            h(Tag, null, '采样 ' + av.sampleCount + ' 条' + (av.aiSimilarityPct !== null && av.aiSimilarityPct !== undefined ? ' · AI相似 ' + av.aiSimilarityPct + '%' : '')),
                            av.groupId ? h(Tag, null, '群 ' + av.groupId) : null
                          ),
                          av.verdict === 'human' &&
                            av.groupId &&
                            h(
                              'div',
                              { className: 'fc-row-ctrl' },
                              h(
                                Button,
                                {
                                  tone: 'primary',
                                  size: 'sm',
                                  onClick: function () {
                                    learnSpeakerNow(av.userId, av.groupId, av.nickname || '');
                                  }
                                },
                                '立即单独学习'
                              )
                            )
                        )
                      );
                    })
                  ),
                  filteredAfeng.length > 10 &&
                    h(
                      'div',
                      { className: 'fc-load-more' },
                      filteredAfeng.length > rosterLimit
                        ? h(Button, { size: 'sm', onClick: function () { setRosterLimit(rosterLimit + 15); } }, '展开更多（剩余 ' + (filteredAfeng.length - rosterLimit) + ' 条）')
                        : h(Button, { size: 'sm', onClick: function () { setRosterLimit(10); } }, '收起为前 10 条')
                    )
                );
              }

              var activeList = rosterTab === 'humanlike'
                ? filteredHighHumanlike
                : (rosterTab === 'whitelist' ? filteredWhitelist : filteredShielded);
              var emptyText = rosterTab === 'humanlike'
                ? '暂无高拟人 AI 放行或候选记录'
                : (rosterTab === 'whitelist' ? '暂无真人白名单记录' : '暂无已屏蔽的其他鱼记录');
              if (activeList.length === 0) {
                return h('div', { className: 'fc-empty' }, emptyText);
              }
              var visibleEntries = activeList.slice(0, rosterLimit);
              return h(
                React.Fragment,
                null,
                h(
                  'div',
                  { className: 'fc-list' },
                  visibleEntries.map(function (rawItem) {
                    if (rawItem && rawItem._kind === 'candidate') {
                      var hp = rawItem.profile;
                      return h(
                        'div',
                        { key: 'hl-cand-' + hp.userId, className: 'fc-item' },
                        h(
                          'div',
                          { className: 'fc-item-head' },
                          h(
                            'div',
                            { className: 'fc-row-ctrl' },
                            h('strong', { className: 'fc-mono' }, hp.userId),
                            hp.nickname ? h('span', null, hp.nickname) : null,
                            h(Tag, { tone: 'accent' }, '高拟人AI·观测中'),
                            h(Tag, { tone: hp.humanlikeScore >= 75 ? 'ok' : 'default' }, '拟人分 ' + hp.humanlikeScore),
                            h(Tag, null, '样本 ' + hp.msgCount + ' 条'),
                            hp.hasAiNickHint ? h(Tag, { tone: 'accent' }, '含AI/主人昵称') : null,
                            hp.llmTier === 'high_humanlike_ai' ? h(Tag, { tone: 'ok' }, 'LLM:high_humanlike_ai') : null
                          ),
                          h(
                            'div',
                            { className: 'fc-row-ctrl' },
                            h(
                              Button,
                              {
                                tone: 'primary',
                                size: 'sm',
                                onClick: function () {
                                  act('allow_humanlike', hp.userId, { nickname: hp.nickname || '', groupId: hp.groupId || '' });
                                }
                              },
                              '确认高拟人放行'
                            ),
                            h(
                              Button,
                              {
                                size: 'sm',
                                onClick: function () {
                                  act('whitelist', hp.userId, { nickname: hp.nickname || '', groupId: hp.groupId || '', reason: '改认为真人白名单' });
                                }
                              },
                              '转为真人白名单'
                            ),
                            h(
                              Button,
                              {
                                tone: 'danger',
                                size: 'sm',
                                onClick: function () {
                                  act('shield', hp.userId, { nickname: hp.nickname || '', groupId: hp.groupId || '', reason: hp.llmReason || '人工确认屏蔽AI' });
                                }
                              },
                              '立即屏蔽'
                            )
                          )
                        ),
                        h(
                          'div',
                          { className: 'fc-row-help' },
                          (hp.llmReason ? '模型评估：' + hp.llmReason + ' · ' : '尚未满足自动放行阈值（暂放「高拟人AI」候选观测，绝不混入正常群友） · ') +
                            (hp.groupId ? '群 ' + hp.groupId : '群聊观测')
                        )
                      );
                    }
                    var it = rawItem && rawItem._kind === 'entry' ? rawItem.entry : rawItem;
                    var isShielded = it.status === 'shielded';
                    var isHumanlike = Boolean(it.isHighHumanlike) || String(it.evidence_json || '').indexOf('high_humanlike_ai') >= 0;
                    var isAfengHuman = Boolean(it.isAfengVerified) || String(it.evidence_json || '').indexOf('afeng_human') >= 0;
                    return h(
                      'div',
                      { key: it.user_id, className: 'fc-item' },
                      h(
                        'div',
                        { className: 'fc-item-head' },
                        h(
                          'div',
                          { className: 'fc-row-ctrl' },
                          h('strong', { className: 'fc-mono' }, it.user_id),
                          it.nickname ? h('span', null, it.nickname) : null,
                          h(Tag, { tone: isShielded ? 'warn' : 'ok' }, isShielded ? '已屏蔽' : (isHumanlike ? '高拟人AI放行' : '真人白名单')),
                          isAfengHuman ? h(Tag, { tone: 'accent' }, '助手认证人类') : null,
                          it.source ? h(Tag, null, it.source === 'auto' ? '自动' : '手动') : null,
                          it.score !== undefined && it.score !== null && isShielded ? h(Tag, null, '嫌疑分 ' + it.score) : null
                        ),
                        h(
                          'div',
                          { className: 'fc-row-ctrl' },
                          isShielded &&
                            h(
                              Button,
                              {
                                tone: 'primary',
                                size: 'sm',
                                onClick: function () {
                                  act('allow_humanlike', it.user_id, { nickname: it.nickname || '', groupId: it.group_id || '' });
                                }
                              },
                              '高拟人AI放行'
                            ),
                          isShielded &&
                            h(
                              Button,
                              {
                                size: 'sm',
                                onClick: function () {
                                  act('unshield', it.user_id, { whitelist: true });
                                }
                              },
                              '解封并加白'
                            ),
                          !isShielded &&
                            isHumanlike &&
                            h(
                              Button,
                              {
                                size: 'sm',
                                onClick: function () {
                                  act('whitelist', it.user_id, { nickname: it.nickname || '', groupId: it.group_id || '', reason: '改认为真人白名单' });
                                }
                              },
                              '转为真人白名单'
                            ),
                          !isShielded &&
                            h(
                              Button,
                              {
                                tone: 'danger',
                                size: 'sm',
                                onClick: function () {
                                  act('shield', it.user_id, { nickname: it.nickname || '', groupId: it.group_id || '', reason: '从放行名单改判屏蔽' });
                                }
                              },
                              '改判屏蔽'
                            ),
                          h(
                            Button,
                            {
                              size: 'sm',
                              onClick: function () {
                                api('/learning/shield/' + encodeURIComponent(it.user_id), { method: 'DELETE' }).then(function () {
                                  props.toast('已移出名单');
                                  load();
                                });
                              }
                            },
                            '移除记录'
                          )
                        )
                      ),
                      h('div', { className: 'fc-row-help' }, (it.reason || '无备注') + (it.group_id ? ' · 群 ' + it.group_id : ''))
                    );
                  })
                ),
                activeList.length > 10 &&
                  h(
                    'div',
                    { className: 'fc-load-more' },
                    activeList.length > rosterLimit
                      ? h(Button, { size: 'sm', onClick: function () { setRosterLimit(rosterLimit + 15); } }, '展开更多（剩余 ' + (activeList.length - rosterLimit) + ' 条）')
                      : h(Button, { size: 'sm', onClick: function () { setRosterLimit(10); } }, '收起为前 10 条')
                  )
              );
            })()
          )
        )
      );
    }

    function MentorSparringTab(props) {
      var cfgM = (props.config && props.config.mentor) || {};
      var fState = React.useState({
        mode: cfgM.mode || 'gemini_api',
        geminiApiKey: '',
        geminiModel: cfgM.geminiModel || 'gemini-2.5-flash',
        geminiBaseUrl: cfgM.geminiBaseUrl || 'https://generativelanguage.googleapis.com',
        claudeApiKey: '',
        claudeModel: cfgM.claudeModel || 'claude-sonnet-4-5',
        claudeBaseUrl: cfgM.claudeBaseUrl || 'https://api.anthropic.com',
        openaiApiKey: '',
        openaiModel: cfgM.openaiModel || '',
        openaiBaseUrl: cfgM.openaiBaseUrl || '',
        chromeHost: cfgM.chromeHost || '127.0.0.1',
        chromePort: String(cfgM.chromePort || 9222),
        defaultTurns: String(cfgM.defaultTurns || 5),
        chromeMaxTurns: String(cfgM.chromeMaxTurns || 4),
        chromeDelayMinSec: String(cfgM.chromeDelayMinSec || 15),
        chromeDelayMaxSec: String(cfgM.chromeDelayMaxSec || 28),
        guideMode: cfgM.guideMode || 'first_n',
        guideFirstSessions: String(cfgM.guideFirstSessions || 3),
        includePersonaInWebGuide: cfgM.includePersonaInWebGuide === true,
        customGuidePrompt: cfgM.customGuidePrompt || '',
        injectIntoChat: cfgM.injectIntoChat !== false,
        saveCleanExemplars: cfgM.saveCleanExemplars !== false
      });
      var form = fState[0];
      var setForm = fState[1];

      React.useEffect(
        function () {
          setForm(function (prev) {
            return Object.assign({}, prev, {
              mode: cfgM.mode || 'gemini_api',
              geminiModel: cfgM.geminiModel || 'gemini-2.5-flash',
              geminiBaseUrl: cfgM.geminiBaseUrl || 'https://generativelanguage.googleapis.com',
              claudeModel: cfgM.claudeModel || 'claude-sonnet-4-5',
              claudeBaseUrl: cfgM.claudeBaseUrl || 'https://api.anthropic.com',
              openaiModel: cfgM.openaiModel || '',
              openaiBaseUrl: cfgM.openaiBaseUrl || '',
              chromeHost: cfgM.chromeHost || '127.0.0.1',
              chromePort: String(cfgM.chromePort || 9222),
              defaultTurns: String(cfgM.defaultTurns || 5),
              chromeMaxTurns: String(cfgM.chromeMaxTurns || 4),
              chromeDelayMinSec: String(cfgM.chromeDelayMinSec || 15),
              chromeDelayMaxSec: String(cfgM.chromeDelayMaxSec || 28),
              guideMode: cfgM.guideMode || 'first_n',
              guideFirstSessions: String(cfgM.guideFirstSessions || 3),
              includePersonaInWebGuide: cfgM.includePersonaInWebGuide === true,
              customGuidePrompt: cfgM.customGuidePrompt || '',
              injectIntoChat: cfgM.injectIntoChat !== false,
              saveCleanExemplars: cfgM.saveCleanExemplars !== false
            });
          });
        },
        [cfgM.mode, cfgM.geminiModel, cfgM.geminiBaseUrl, cfgM.claudeModel, cfgM.claudeBaseUrl, cfgM.openaiModel, cfgM.openaiBaseUrl, cfgM.chromeHost, cfgM.chromePort, cfgM.defaultTurns, cfgM.chromeMaxTurns, cfgM.chromeDelayMinSec, cfgM.chromeDelayMaxSec, cfgM.guideMode, cfgM.guideFirstSessions, cfgM.includePersonaInWebGuide, cfgM.customGuidePrompt, cfgM.injectIntoChat, cfgM.saveCleanExemplars]
      );

      var sState = React.useState({
        running: false,
        currentSession: null,
        recentSessions: [],
        samples: [],
        sampleCount: 0,
        guideStats: { totalGuided: 0, byConversation: {} },
        defaultGuidePreview: '',
        topics: [],
        launchHint: ''
      });
      var mState = sState[0];
      var setMState = sState[1];

      var pvState = React.useState(false);
      var showGuidePreview = pvState[0];
      var setShowGuidePreview = pvState[1];

      var pState = React.useState(null);
      var probeInfo = pState[0];
      var setProbeInfo = pState[1];

      var tState = React.useState('');
      var selectedTopic = tState[0];
      var setSelectedTopic = tState[1];

      var rState = React.useState(null);
      var lastRunResult = rState[0];
      var setLastRunResult = rState[1];

      var busyState = React.useState(false);
      var busy = busyState[0];
      var setBusy = busyState[1];

      function loadState() {
        api('/mentor/state').then(function (r) {
          if (r && r.ok) setMState(r);
        });
      }

      React.useEffect(function () {
        loadState();
      }, []);

      React.useEffect(
        function () {
          if (!mState.running) return;
          var timer = setInterval(loadState, 2500);
          return function () {
            clearInterval(timer);
          };
        },
        [mState.running]
      );

      function saveMentorConfig(extraPatch, okMsg) {
        var payload = Object.assign(
          {
            mode: form.mode,
            geminiModel: form.geminiModel,
            geminiBaseUrl: form.geminiBaseUrl,
            claudeModel: form.claudeModel,
            claudeBaseUrl: form.claudeBaseUrl,
            openaiModel: form.openaiModel,
            openaiBaseUrl: form.openaiBaseUrl,
            chromeHost: form.chromeHost,
            chromePort: Number(form.chromePort) || 9222,
            defaultTurns: Number(form.defaultTurns) || 5,
            chromeMaxTurns: Number(form.chromeMaxTurns) || 4,
            chromeDelayMinSec: Number(form.chromeDelayMinSec) || 15,
            chromeDelayMaxSec: Number(form.chromeDelayMaxSec) || 28,
            guideMode: form.guideMode || 'first_n',
            guideFirstSessions: Number(form.guideFirstSessions) || 3,
            includePersonaInWebGuide: form.includePersonaInWebGuide === true,
            customGuidePrompt: String(form.customGuidePrompt || '').trim(),
            injectIntoChat: form.injectIntoChat,
            saveCleanExemplars: form.saveCleanExemplars
          },
          extraPatch || {}
        );
        if (String(form.geminiApiKey || '').trim()) payload.geminiApiKey = String(form.geminiApiKey).trim();
        if (String(form.claudeApiKey || '').trim()) payload.claudeApiKey = String(form.claudeApiKey).trim();
        if (String(form.openaiApiKey || '').trim()) payload.openaiApiKey = String(form.openaiApiKey).trim();
        api('/mentor/config', { method: 'POST', body: payload }).then(function (r) {
          if (r && r.ok) {
            setForm(Object.assign({}, form, { geminiApiKey: '', claudeApiKey: '', openaiApiKey: '' }));
            props.toast(okMsg || '语感陪练配置已保存');
            props.onRefresh && props.onRefresh();
          } else {
            props.toast((r && r.error) || '保存失败', 'err');
          }
        });
      }

      function probeChrome() {
        api('/mentor/probe-chrome', {
          method: 'POST',
          body: { chromePort: Number(form.chromePort) || 9222 }
        }).then(function (r) {
          setProbeInfo(r);
          if (r && r.ok) {
            props.toast('已发现可见 Chrome Gemini 标签页');
          } else {
            props.toast((r && r.error) || '未检测到 Gemini 标签页', 'warn');
          }
        });
      }

      function startSparring() {
        setBusy(true);
        setLastRunResult(null);
        var turns = form.mode === 'chrome_cdp' ? Number(form.chromeMaxTurns) || 4 : Number(form.defaultTurns) || 5;
        api('/mentor/run', {
          method: 'POST',
          body: {
            mode: form.mode,
            topic: String(selectedTopic || '').trim(),
            turns: turns
          }
        })
          .then(function (r) {
            setBusy(false);
            setLastRunResult(r);
            loadState();
            if (r && r.ok) {
              var added = r.harvest ? r.harvest.addedSamples || 0 : 0;
              props.toast('陪练完成，新增 ' + added + ' 条去八股自然语感样本', 'ok');
            } else if (r && r.status === 'human_intervention_required') {
              props.toast('检测到登录或人机验证，已暂停并交还 Chrome 窗口处理', 'warn');
            } else {
              props.toast((r && r.error) || '陪练运行失败', 'err');
            }
          })
          .catch(function (err) {
            setBusy(false);
            props.toast(String((err && err.message) || err), 'err');
          });
      }

      function stopSparring() {
        api('/mentor/stop', { method: 'POST', body: {} }).then(function () {
          props.toast('已发送停止陪练指令', 'warn');
          loadState();
        });
      }

      function sendGuideOnly() {
        setBusy(true);
        api('/mentor/send-guide', {
          method: 'POST',
          body: {
            mode: form.mode,
            topic: String(selectedTopic || '').trim(),
            customGuidePrompt: String(form.customGuidePrompt || '').trim()
          }
        })
          .then(function (r) {
            setBusy(false);
            loadState();
            if (r && r.ok) {
              props.toast('引导握手已发送，对方确认：' + (r.ackText || '收到').slice(0, 32), 'ok');
            } else if (r && r.status === 'human_intervention_required') {
              props.toast('检测到登录或人机验证，已暂停并交还 Chrome 窗口处理', 'warn');
            } else {
              props.toast((r && r.error) || '发送前置引导失败', 'err');
            }
          })
          .catch(function (err) {
            setBusy(false);
            props.toast(String((err && err.message) || err), 'err');
          });
      }

      function resetGuideStats() {
        api('/mentor/reset-guide', { method: 'POST', body: {} }).then(function (r) {
          if (r && r.ok) {
            props.toast('已重置引导计数，下次对话将重新引导', 'ok');
            loadState();
          }
        });
      }

      var activeSess = mState.currentSession || (lastRunResult && lastRunResult.session) || (mState.recentSessions && mState.recentSessions[0]) || null;
      var topicOptions = [{ value: '', label: '随机抽取生活话题 (' + ((mState.topics && mState.topics.length) || 0) + ' 个)' }].concat(
        (mState.topics || []).map(function (tp) {
          return { value: tp, label: tp };
        })
      );

      return h(
        React.Fragment,
        null,
        h(
          Group,
          {
            title: '高拟人模型语感陪练工坊（官方 API + 本机可见 Chrome CDP）',
            desc: '零反代、零 Cookie 提取：让本地小鱼直接与自然口语强的 Gemini / Claude 网友式对聊几轮，自动去八股滤净后同时反哺群聊与私聊',
            collapsible: true,
            defaultOpen: false,
            badge: 'API 与 Chrome 配置',
            extra: h(
              Button,
              {
                tone: 'primary',
                size: 'sm',
                onClick: function () {
                  saveMentorConfig();
                }
              },
              '保存配置'
            )
          },
          h(
            Row,
            { label: '陪练通道模式', help: '官方 API 支持 AI Studio 免费密钥；Chrome CDP 仅连本机可见窗口的已登录 Gemini 标签页' },
            h(Seg, {
              value: form.mode,
              options: [
                { value: 'gemini_api', label: 'Gemini 官方 API' },
                { value: 'claude_api', label: 'Claude 官方 API' },
                { value: 'chrome_cdp', label: '本机 Chrome 网页 CDP' },
                { value: 'openai_compat', label: '其他兼容 API' }
              ],
              onChange: function (v) {
                setForm(Object.assign({}, form, { mode: v }));
              }
            })
          ),
          form.mode === 'gemini_api' &&
            h(
              Row,
              {
                label: 'Gemini 官方 API',
                help: cfgM.hasGeminiApiKey ? '已安全保存 Key（留空保持不变）；系统代理将自动沿用 网络/VPN 适配设置' : '填写 Google AI Studio 官方 API Key（本地加密落盘不回显）'
              },
              h(Tag, { tone: cfgM.hasGeminiApiKey ? 'ok' : 'warn' }, cfgM.hasGeminiApiKey ? 'Key 已保存' : '未配置 Key'),
              h(Input, {
                type: 'password',
                mono: true,
                width: '210px',
                value: form.geminiApiKey,
                placeholder: cfgM.hasGeminiApiKey ? '留空沿用已保存 Key，或输入新 Key' : 'AIza...',
                onChange: function (v) {
                  setForm(Object.assign({}, form, { geminiApiKey: v }));
                }
              }),
              h(Input, {
                mono: true,
                width: '175px',
                value: form.geminiModel,
                placeholder: 'gemini-2.5-flash',
                onChange: function (v) {
                  setForm(Object.assign({}, form, { geminiModel: v }));
                }
              }),
              cfgM.hasGeminiApiKey &&
                h(
                  Button,
                  {
                    size: 'sm',
                    tone: 'danger',
                    onClick: function () {
                      saveMentorConfig({ clearGeminiApiKey: true }, '已清除 Gemini API Key');
                    }
                  },
                  '清 Key'
                )
            ),
          form.mode === 'claude_api' &&
            h(
              Row,
              {
                label: 'Claude 官方 API',
                help: cfgM.hasClaudeApiKey ? '已安全保存 Key（留空保持不变）' : '填写 Anthropic 官方 API Key（x-api-key 直连）'
              },
              h(Tag, { tone: cfgM.hasClaudeApiKey ? 'ok' : 'warn' }, cfgM.hasClaudeApiKey ? 'Key 已保存' : '未配置 Key'),
              h(Input, {
                type: 'password',
                mono: true,
                width: '210px',
                value: form.claudeApiKey,
                placeholder: cfgM.hasClaudeApiKey ? '留空沿用已保存 Key，或输入新 Key' : 'sk-ant-...',
                onChange: function (v) {
                  setForm(Object.assign({}, form, { claudeApiKey: v }));
                }
              }),
              h(Input, {
                mono: true,
                width: '185px',
                value: form.claudeModel,
                placeholder: 'claude-sonnet-4-5',
                onChange: function (v) {
                  setForm(Object.assign({}, form, { claudeModel: v }));
                }
              }),
              cfgM.hasClaudeApiKey &&
                h(
                  Button,
                  {
                    size: 'sm',
                    tone: 'danger',
                    onClick: function () {
                      saveMentorConfig({ clearClaudeApiKey: true }, '已清除 Claude API Key');
                    }
                  },
                  '清 Key'
                )
            ),
          form.mode === 'openai_compat' &&
            h(
              Row,
              { label: '官方 OpenAI 兼容端点', help: '仅支持官方或你自托管的兼容网关（非网页 Cookie 反代）' },
              h(Tag, { tone: cfgM.hasOpenaiApiKey ? 'ok' : 'warn' }, cfgM.hasOpenaiApiKey ? 'Key 已保存' : '可选 Key'),
              h(Input, {
                mono: true,
                width: '210px',
                value: form.openaiBaseUrl,
                placeholder: 'https://.../v1',
                onChange: function (v) {
                  setForm(Object.assign({}, form, { openaiBaseUrl: v }));
                }
              }),
              h(Input, {
                mono: true,
                width: '150px',
                value: form.openaiModel,
                placeholder: '模型名',
                onChange: function (v) {
                  setForm(Object.assign({}, form, { openaiModel: v }));
                }
              }),
              h(Input, {
                type: 'password',
                mono: true,
                width: '160px',
                value: form.openaiApiKey,
                placeholder: 'sk-...',
                onChange: function (v) {
                  setForm(Object.assign({}, form, { openaiApiKey: v }));
                }
              })
            ),
          form.mode === 'chrome_cdp' &&
            h(
              React.Fragment,
              null,
              h(
                Row,
                {
                  label: '本机可见 Chrome 调试端口',
                  help: '严格仅连 127.0.0.1 可见 Chrome 窗口：需你先手动登录 gemini.google.com，每次间隔 15-28s 慢聊，遇登录/验证码立刻暂停还给你操作'
                },
                h(Input, {
                  mono: true,
                  width: '100px',
                  value: form.chromePort,
                  placeholder: '9222',
                  onChange: function (v) {
                    setForm(Object.assign({}, form, { chromePort: v }));
                  }
                }),
                h(Button, { size: 'sm', onClick: probeChrome }, '探测本机 Chrome Gemini 标签页'),
                probeInfo &&
                  h(
                    Tag,
                    { tone: probeInfo.ok ? 'ok' : 'warn' },
                    probeInfo.ok
                      ? '已连接: ' + ((probeInfo.geminiTab && probeInfo.geminiTab.title) || 'Gemini')
                      : probeInfo.error || '未连接'
                  )
              ),
              h(
                Row,
                { label: 'Windows Chrome 启动命令', help: '用此命令另开一个可见 Chrome 配置目录并手动登录 Gemini，勿与系统 Cookie 混淆' },
                h('code', { className: 'fc-mono', style: { fontSize: '12px', wordBreak: 'break-all' } }, mState.launchHint || ''),
                h(
                  Button,
                  {
                    size: 'sm',
                    onClick: function () {
                      var cmd = mState.launchHint || '';
                      if (navigator.clipboard && cmd) {
                        navigator.clipboard.writeText(cmd).then(function () {
                          props.toast('启动命令已复制');
                        });
                      }
                    }
                  },
                  '复制'
                )
              )
            ),
          h(
            Row,
            {
              label: '陪练前置提示词引导',
              help: 'API 模式原生支持风格引导；Gemini 网页端如果在聊天气泡夹带风格改写提示易触发“设计用途”拦截，因此网页模式默认直接用纯生活话题开聊（需要长期人设/风格建议直接写进 Gemini 网页 Gem 或「已保存的信息」）'
            },
            h(Seg, {
              value: form.guideMode,
              options: [
                { value: 'first_n', label: '前 N 次自动引导' },
                { value: 'always', label: '每次开局都引导' },
                { value: 'off', label: '跳过引导' }
              ],
              onChange: function (v) {
                setForm(Object.assign({}, form, { guideMode: v }));
              }
            }),
            form.guideMode === 'first_n' &&
              h(Input, {
                mono: true,
                width: '68px',
                value: form.guideFirstSessions,
                placeholder: '3',
                onChange: function (v) {
                  setForm(Object.assign({}, form, { guideFirstSessions: v }));
                }
              }),
            h(Tag, null, '已引导 ' + ((mState.guideStats && mState.guideStats.totalGuided) || 0) + ' 次'),
            h(
              Button,
              {
                size: 'sm',
                disabled: busy || mState.running,
                onClick: sendGuideOnly
              },
              '仅发送引导预热'
            ),
            h(
              Button,
              {
                size: 'sm',
                onClick: resetGuideStats
              },
              '重置计数'
            ),
            form.mode === 'chrome_cdp' &&
              h(
                'span',
                { className: 'fc-row-ctrl', style: { marginLeft: '8px' } },
                h('span', { className: 'fc-row-help' }, '附带小鱼人设摘要'),
                h(Switch, {
                  checked: form.includePersonaInWebGuide,
                  onChange: function (v) { setForm(Object.assign({}, form, { includePersonaInWebGuide: v })); }
                })
              )
          ),
          h(
            Row,
            {
              label: '自定义引导补充词',
              help: '留空则自动根据当前小鱼人设 + 反八股约束生成引导；可补充群气氛/吐槽倾向'
            },
            h(Area, {
              rows: 3,
              value: form.customGuidePrompt,
              placeholder: '可选补充要求（例如：偏二次元游戏群调侃氛围、回复尽量不超过25字）',
              onChange: function (v) {
                setForm(Object.assign({}, form, { customGuidePrompt: v }));
              }
            }),
            h(
              Button,
              {
                size: 'sm',
                onClick: function () {
                  setShowGuidePreview(!showGuidePreview);
                }
              },
              showGuidePreview ? '收起默认引导预览' : '查看默认引导词'
            )
          ),
          showGuidePreview &&
            mState.defaultGuidePreview &&
            h(
              'div',
              { className: 'fc-item', style: { marginBottom: '8px' } },
              h('div', { className: 'fc-item-head' }, h('strong', null, '默认 Phase 0 前置引导提示词预览')),
              h('pre', { style: { margin: 0, whiteSpace: 'pre-wrap', fontSize: '12px' } }, mState.defaultGuidePreview)
            ),
          h(
            Row,
            { label: '语感注入与正样例沉淀', help: '关闭后暂停引用陪练句，但不删除已有样本' },
            h('span', { className: 'fc-row-help' }, '双通道注入群聊与私聊'),
            h(Switch, {
              checked: form.injectIntoChat,
              onChange: function (v) {
                setForm(Object.assign({}, form, { injectIntoChat: v }));
              }
            }),
            h('span', { className: 'fc-row-help' }, '高分自然回话写入正样例库'),
            h(Switch, {
              checked: form.saveCleanExemplars,
              onChange: function (v) {
                setForm(Object.assign({}, form, { saveCleanExemplars: v }));
              }
            })
          )
        ),
        h(
          Group,
          {
            title: '开启一局语感陪练',
            desc: '挑一个贴近日常的小话题让两个模型直接自由交锋 3-6 轮，不预设客套话，只收割干净口语'
          },
          h(
            Row,
            { label: '话题与轮次' },
            h(Select, {
              width: '230px',
              value: selectedTopic,
              options: topicOptions,
              onChange: function (v) {
                setSelectedTopic(v);
              }
            }),
            h(Input, {
              width: '180px',
              value: selectedTopic,
              placeholder: '也可手写具体话题',
              onChange: function (v) {
                setSelectedTopic(v);
              }
            }),
            h(Input, {
              mono: true,
              width: '72px',
              value: form.mode === 'chrome_cdp' ? form.chromeMaxTurns : form.defaultTurns,
              placeholder: '4',
              onChange: function (v) {
                if (form.mode === 'chrome_cdp') {
                  setForm(Object.assign({}, form, { chromeMaxTurns: v }));
                } else {
                  setForm(Object.assign({}, form, { defaultTurns: v }));
                }
              }
            }),
            h(
              Button,
              {
                tone: 'primary',
                disabled: busy || mState.running,
                onClick: startSparring
              },
              busy || mState.running ? '陪练进行中...' : '开始本轮陪练'
            ),
            (busy || mState.running) &&
              h(
                Button,
                {
                  tone: 'danger',
                  size: 'sm',
                  onClick: stopSparring
                },
                '停止'
              )
          ),
          lastRunResult &&
            lastRunResult.status === 'human_intervention_required' &&
            h(
              'div',
              { className: 'fc-item', style: { borderColor: 'var(--fc-warn, #d97706)' } },
              h('strong', null, '需要人工操作 Chrome 窗口'),
              h('div', { className: 'fc-row-help' }, lastRunResult.error || '检测到登录墙或人机验证，已停止自动化。请在可见 Chrome 完成处理后再试。')
            ),
          activeSess &&
            h(
              'div',
              { className: 'fc-list', style: { marginTop: '8px' } },
              h(
                'div',
                { className: 'fc-item-head' },
                h('strong', null, '最近陪练记录：' + (activeSess.topic || '日常闲聊')),
                h(
                  'div',
                  { className: 'fc-row-ctrl' },
                  h(Tag, { tone: activeSess.status === 'completed' ? 'ok' : activeSess.status === 'paused_human_required' ? 'warn' : 'err' }, activeSess.status || 'unknown'),
                  h('span', { className: 'fc-row-help' }, '收割样本 +' + (activeSess.addedSamples || 0) + ' · ' + fmtTime(activeSess.startedAt))
                )
              ),
              activeSess.bootstrap &&
                (activeSess.bootstrap.sent || activeSess.bootstrap.skippedReason) &&
                h(
                  'div',
                  { className: 'fc-item' },
                  h(
                    'div',
                    { className: 'fc-item-head' },
                    h('strong', null, 'Phase 0 · 陪练前置引导握手（不计入样本）'),
                    h(Tag, { tone: activeSess.bootstrap.sent ? 'ok' : 'accent' }, activeSess.bootstrap.sent ? '已先发引导' : '跳过: ' + activeSess.bootstrap.skippedReason)
                  ),
                  activeSess.bootstrap.sent &&
                    h('div', { className: 'fc-row-help' }, '对方确认：' + (activeSess.bootstrap.ackText || '（已确认）'))
                ),
              (activeSess.turns || []).map(function (t) {
                return h(
                  'div',
                  { key: 'mt-' + t.turn, className: 'fc-item' },
                  h(
                    'div',
                    { className: 'fc-item-head' },
                    h('span', { className: 'fc-mono' }, '第 ' + t.turn + ' 轮'),
                    h('span', { className: 'fc-row-help' }, '导师Slop=' + (t.mentorSlop || 0) + ' | 小鱼Slop=' + (t.companionSlop || 0))
                  ),
                  h('div', null, h('strong', null, '高拟人陪练：'), t.mentorText || ''),
                  t.companionText && h('div', { style: { marginTop: '4px' } }, h('strong', null, '小鱼接话：'), t.companionText)
                );
              })
            )
        ),
        h(
          Group,
          {
            title: '已沉淀陪练自然语感样本 (' + (mState.sampleCount || 0) + ' 条)',
            desc: '以下句段均已通过 isCleanLearningLine + scoreSlop=0 + scoreFishStyle=0 检查，每次对话随机轮换抽 2 条作为纯质感参考',
            collapsible: true,
            defaultOpen: false,
            badge: (mState.sampleCount || 0) + ' 条样本',
            extra: mState.sampleCount > 0 &&
              h(
                Button,
                {
                  size: 'sm',
                  tone: 'danger',
                  onClick: function () {
                    api('/mentor/samples/delete', { method: 'POST', body: { clearAll: true } }).then(function (r) {
                      if (r && r.ok) {
                        props.toast('已清空陪练样本');
                        loadState();
                      }
                    });
                  }
                },
                '清空全部'
              )
          },
          !mState.samples || mState.samples.length === 0
            ? h('div', { className: 'fc-row-help' }, '暂无陪练样本，运行一局陪练后自动收割入库。')
            : h(
                'div',
                { className: 'fc-list' },
                mState.samples.map(function (sp, idx) {
                  return h(
                    'div',
                    { key: 'ms-' + idx, className: 'fc-item' },
                    h(
                      'div',
                      { className: 'fc-item-head' },
                      h('span', null, sp.text),
                      h(
                        'div',
                        { className: 'fc-row-ctrl' },
                        h(Tag, null, sp.mode || 'api'),
                        h('span', { className: 'fc-row-help' }, sp.topic || ''),
                        h(
                          Button,
                          {
                            size: 'sm',
                            onClick: function () {
                              api('/mentor/samples/delete', { method: 'POST', body: { index: idx } }).then(function (r) {
                                if (r && r.ok) loadState();
                              });
                            }
                          },
                          '删'
                        )
                      )
                    )
                  );
                })
              )
        )
      );
    }

    function VideoSession(props) {
      var item = props.item;
      var busy = props.busy || item.busy;
      var text = React.useState('');
      var comment = React.useState(false);
      var reply = React.useState(false);
      var draft = item.draft;
      React.useEffect(function () { text[1](draft ? draft.text : ''); }, [draft && draft.id]);
      function send(action, rest) { props.run(Object.assign({ action: action, id: item.id }, rest || {})); }
      var auto = item.auto;
      var canComment = Boolean(item.account);
      var publicMode = canComment && (comment[0] || reply[0]);
      function flag(label, setting, granted) {
        return h('span', { className: 'fc-cinema-flag' }, h(Switch, {
          checked: auto ? granted : canComment && setting[0], label: label,
          disabled: busy || auto || !canComment, onChange: setting[1]
        }), label);
      }
      return h('article', { className: 'fc-screening' },
        h('div', { className: 'fc-cinema-line' },
          h(Tag, { tone: 'accent' }, item.platform === 'bilibili' ? 'B 站' : '抖音'),
          h(State, { tone: auto ? 'ok' : 'mute', label: auto ? '自主浏览中' : '手动共赏' }),
          h('span', { className: 'fc-cinema-grow' }),
          h(Button, { size: 'sm', onClick: function () { send('stop'); } }, '停止并解绑')),
        h('h3', null, item.title || item.videoId),
        h('div', { className: 'fc-cinema-meta' }, item.videoId, ' · ', item.account ? '账号 ' + item.account : '未识别登录账号，仅可观看', ' · ', item.model),
        item.observation && h('div', { className: 'fc-watch-note' },
          h('small', null, '小鱼看到了什么 · ' + item.count + ' 帧 · ' + fmtTime(item.at)),
          h('p', null, item.observation)),
        h('div', { className: 'fc-cinema-line', role: 'status' },
          h('span', null, item.busy ? '正在看这条视频…' : item.message),
          auto && item.nextAt ? h('small', null, '下次看看 · ' + fmtTime(item.nextAt)) : null),
        item.lastPost && h('div', { className: 'fc-cinema-meta' }, '上次公开发言：', item.lastPost),
        !auto && draft && h('div', { className: 'fc-film-draft' },
          h('strong', null, draft.target ? '回复这条评论' : '公开评论草稿'),
          draft.target && h('blockquote', null, draft.target),
          h('textarea', { className: 'fc-area', 'aria-label': '公开发言正文', maxLength: 100, rows: 2, disabled: busy,
            value: text[0], onChange: function (e) { text[1](e.target.value); } }),
          h('div', { className: 'fc-cinema-line' },
            h('small', null, '以 ' + item.account + ' 公开发布 · ' + text[0].length + '/100'),
            h('span', { className: 'fc-cinema-grow' }),
            h(Button, { size: 'sm', disabled: busy, onClick: function () { send('discard'); } }, '放弃'),
            h(Button, { size: 'sm', tone: 'primary', disabled: busy || !text[0].trim(), onClick: function () {
              send('publish', { draftId: draft.id, text: text[0] });
            } }, draft.target ? '确认回复' : '确认发布'))),
        !draft && h('div', { className: 'fc-cinema-line fc-permissions' },
          !auto && h(Button, { tone: 'primary', disabled: busy, onClick: function () { send('watch'); } }, '一起看这条'),
          h('span', { className: 'fc-cinema-grow' }),
          flag('自主发评', comment, item.comment), flag('自主回评', reply, item.reply),
          !auto && h(Button, { disabled: busy || !props.enabled, onClick: function () {
            send('start', { comment: canComment && comment[0], reply: canComment && reply[0] });
          } }, publicMode ? '授权自主浏览和发言' : '让小鱼自己看')),
        !draft && h('small', { className: 'fc-cinema-meta' }, !auto && !props.enabled ? '开启下方「定时自动冲浪」后才可自主浏览。'
          : (auto ? item.comment || item.reply : publicMode) ? '自主模式会用上方账号直接公开发言，不再逐条确认。停止后请核对已发出的内容。'
          : '自主模式会在空闲时切换视频，只看不发言。手动共赏的草稿需你确认。'));
    }

    function VideoStudio(props) {
      var state = React.useState({ sessions: [] });
      var tabs = React.useState([]);
      var loading = React.useState(false);
      var notice = React.useState('');
      var version = React.useRef(0);
      var pending = React.useRef(false);
      var data = state[0];
      function run(body) {
        if (pending.current && !(body && body.action === 'stop')) return;
        var token = ++version.current;
        if (body) { pending.current = true; loading[1](true); notice[1](''); }
        api('/learning/social/video', body ? { method: 'POST', body: body } : {}).then(function (r) {
          if (version.current !== token) return;
          if (Array.isArray(r.sessions)) state[1](r);
          if (Array.isArray(r.tabs)) {
            tabs[1](r.tabs);
            if (!r.tabs.length) notice[1]('没有找到视频页。请在本机 Chrome 中打开 B 站或抖音视频。');
          }
          if (r.ok && body && body.action === 'bind') tabs[1]([]);
          if (r.warning) notice[1](r.warning);
          if (!r.ok) notice[1](r.error || '操作未确认，请先核对原页面。');
        }).catch(function () {
          if (version.current === token) notice[1]('未收到操作回执，请检查原页面，不要重复发送。');
        }).finally(function () {
          if (version.current === token) { pending.current = false; loading[1](false); }
        });
      }
      React.useEffect(function () {
        run();
        var timer = setInterval(function () { if (!document.hidden && !pending.current) run(); }, 12000);
        return function () { clearInterval(timer); version.current++; };
      }, []);
      return h('section', { className: 'fc-cinema', 'aria-label': '小鱼放映室' },
        h('div', { className: 'fc-cinema-head' },
          h('div', { className: 'fc-projector', 'aria-hidden': true },
            h('svg', { viewBox: '0 0 64 64', width: 46, height: 46, fill: 'none' },
              h('rect', { x: 5, y: 10, width: 54, height: 43, rx: 9, stroke: 'currentColor', strokeWidth: 2.4 }),
              h('path', { d: 'M8 38Q19 31 32 41T57 37V44Q57 51 50 51H14Q7 51 7 44Z', fill: 'currentColor', opacity: 0.32 }),
              h('path', { d: 'M26 21L43 31L26 41Z', fill: 'currentColor' }))),
          h('div', { className: 'fc-cinema-grow' }, h('h2', null, '小鱼放映室'),
            h('div', { className: 'fc-cinema-meta' }, data.limits ? '今日自主观看 ' + data.views + '/' + data.limits.views + ' · 公开提交 ' + data.posts + '/' + data.limits.posts : 'B 站 · 抖音')),
          h(Button, { disabled: loading[0] || !props.readable, tone: data.sessions.length ? 'default' : 'primary', onClick: function () { run({ action: 'tabs' }); } }, loading[0] ? '处理中…' : '选择视频页')),
        h('p', { className: 'fc-cinema-guide' }, props.readable ? '在已连接本机调试端口的 Chrome 窗口打开视频，保持可见。每站可选一页，重启后需重新授权。' : '请先在下方设置中开启 Chrome 标签页读取。'),
        h('small', { className: 'fc-cinema-meta' }, '把标题、1–3 张无声画面和少量公开评论交给当前模型。DSH 可能留存附件并计费。'),
        notice[0] && h('div', { className: 'fc-cinema-alert', role: 'alert' }, notice[0]),
        tabs[0].length > 0 && h('div', { className: 'fc-cinema-picker' }, tabs[0].map(function (tab) {
          return h('button', { type: 'button', key: tab.id, disabled: loading[0], onClick: function () { run({ action: 'bind', tabId: tab.id }); } },
            h('b', null, tab.platform === 'bilibili' ? 'B 站' : '抖音'), h('span', null, tab.title || '视频页'), h('span', null, '选定 →'));
        })),
        data.sessions.map(function (item) { return h(VideoSession, { key: item.id, item: item, busy: loading[0], run: run, enabled: props.enabled }); }));
    }

    function SocialSurfTab(props) {
      var cfgS = (props.config && props.config.learning && props.config.learning.socialFeed) || {};
      var formState = React.useState({
        enabled: cfgS.enabled !== false,
        enableBilibili: cfgS.enableBilibili !== false,
        enableDouyinHot: cfgS.enableDouyinHot !== false,
        enableChromeTabRead: cfgS.enableChromeTabRead !== false,
        autoRefreshHours: String(valueOr(cfgS.autoRefreshHours, 6)),
        maxVideosPerRun: String(valueOr(cfgS.maxVideosPerRun, 6)),
        biliCategories: Array.isArray(cfgS.biliCategories) ? cfgS.biliCategories.join(', ') : '',
        injectIntoChat: cfgS.injectIntoChat !== false,
        injectTrendsOnMatch: cfgS.injectTrendsOnMatch !== false
      });
      var form = formState[0];
      var setForm = formState[1];

      React.useEffect(
        function () {
          setForm({
            enabled: cfgS.enabled !== false,
            enableBilibili: cfgS.enableBilibili !== false,
            enableDouyinHot: cfgS.enableDouyinHot !== false,
            enableChromeTabRead: cfgS.enableChromeTabRead !== false,
            autoRefreshHours: String(valueOr(cfgS.autoRefreshHours, 6)),
            maxVideosPerRun: String(valueOr(cfgS.maxVideosPerRun, 6)),
            biliCategories: Array.isArray(cfgS.biliCategories) ? cfgS.biliCategories.join(', ') : '',
            injectIntoChat: cfgS.injectIntoChat !== false,
            injectTrendsOnMatch: cfgS.injectTrendsOnMatch !== false
          });
        },
        [cfgS.enabled, cfgS.enableBilibili, cfgS.enableDouyinHot, cfgS.enableChromeTabRead, cfgS.autoRefreshHours, cfgS.maxVideosPerRun, cfgS.biliCategories, cfgS.injectIntoChat, cfgS.injectTrendsOnMatch]
      );

      var stState = React.useState({ samples: [], sampleCount: 0, trends: [], trendsCount: 0, state: {} });
      var socialState = stState[0];
      var setSocialState = stState[1];

      var bvState = React.useState('');
      var bvid = bvState[0];
      var setBvid = bvState[1];

      var busyState = React.useState(false);
      var busy = busyState[0];
      var setBusy = busyState[1];

      var mpState = React.useState('bilibili');
      var manualPlatform = mpState[0];
      var setManualPlatform = mpState[1];
      var mtState = React.useState('');
      var manualTitle = mtState[0];
      var setManualTitle = mtState[1];
      var mxState = React.useState('');
      var manualText = mxState[0];
      var setManualText = mxState[1];

      function loadStatus() {
        api('/learning/social/status').then(function (r) {
          if (r && r.ok) setSocialState(r);
        });
      }
      React.useEffect(loadStatus, []);

      function saveConfig() {
        setBusy(true);
        api('/learning/social/config', {
          method: 'POST',
          body: {
            enabled: form.enabled,
            enableBilibili: form.enableBilibili,
            enableDouyinHot: form.enableDouyinHot,
            enableChromeTabRead: form.enableChromeTabRead,
            autoRefreshHours: Math.max(1, Math.min(72, Math.round(Number(form.autoRefreshHours) || 6))),
            maxVideosPerRun: Math.max(1, Math.min(12, Math.round(Number(form.maxVideosPerRun) || 6))),
            biliCategories: String(form.biliCategories || '').split(/[,，\s]+/).map(function (x) { return x.trim(); }).filter(Boolean),
            injectIntoChat: form.injectIntoChat,
            injectTrendsOnMatch: form.injectTrendsOnMatch
          }
        })
          .then(function (r) {
            if (r && r.ok) {
              setSocialState(r);
              props.toast('B站/抖音冲浪养人味配置已保存', 'ok');
              props.onRefresh();
            } else {
              props.toast((r && r.error) || '保存失败', 'err');
            }
          })
          .finally(function () { setBusy(false); });
      }

      function runSurf(source, customBvid) {
        setBusy(true);
        api('/learning/social/surf', {
          method: 'POST',
          body: {
            source: source,
            bvid: customBvid || ''
          }
        })
          .then(function (r) {
            if (r && r.status === 'human_intervention_required') {
              props.toast(r.error || '检测到登录或验证码，请先在 Chrome 手动处理', 'warn');
              return;
            }
            if (r && r.status && Array.isArray(r.status.samples)) setSocialState(r.status);
            else loadStatus();
            var run = (r && r.run) || {};
            if (r && r.ok) {
              props.toast(
                '冲浪完成：干净语料 ' + (run.cleanCount || 0) + ' 条 · 新增样本+' + (run.addedSamples || 0) + ' · 热梗+' + (run.addedTrends || 0) + ' · 黑话+' + (run.termsLearned || 0),
                'ok'
              );
              props.onRefresh();
            } else {
              props.toast((r && r.error) || (run && run.error) || '部分来源暂未拉取到内容', 'warn');
            }
          })
          .finally(function () { setBusy(false); });
      }

      function submitManual() {
        if (!String(manualText || '').trim()) {
          props.toast('请先粘贴弹幕或热评内容（一行一条）', 'warn');
          return;
        }
        setBusy(true);
        api('/learning/social/ingest', {
          method: 'POST',
          body: {
            platform: manualPlatform,
            title: String(manualTitle || '').trim(),
            text: manualText
          }
        })
          .then(function (r) {
            if (r && r.status && Array.isArray(r.status.samples)) setSocialState(r.status);
            else loadStatus();
            if (r && r.ok) {
              setManualTitle('');
              setManualText('');
              props.toast('已投喂吸收：有效 ' + (r.cleanCount || 0) + ' 条 · 样本+' + (r.addedSamples || 0) + ' · 黑话+' + (r.termsLearned || 0), 'ok');
              props.onRefresh();
            } else {
              props.toast((r && r.error) || '投喂未通过净水过滤', 'warn');
            }
          })
          .finally(function () { setBusy(false); });
      }

      var sState = (socialState && socialState.state) || {};
      var samples = Array.isArray(socialState && socialState.samples) ? socialState.samples : [];
      var trends = Array.isArray(socialState && socialState.trends) ? socialState.trends : [];
      var recentRuns = Array.isArray(sState.recentRuns) ? sState.recentRuns : [];

      return h(
        React.Fragment,
        null,
        h(VideoStudio, { enabled: cfgS.enabled !== false, readable: cfgS.enableChromeTabRead !== false }),
        h(
          Group,
          {
            title: '热榜、弹幕与语感学习',
            desc: '这里学习公开文字，不取画面、不发评论。定时冲浪总开关也控制小鱼自主浏览。',
            collapsible: true,
            defaultOpen: false,
            badge: '自动刷网配置',
            extra: h(
              'div',
              { className: 'fc-row-ctrl' },
              h(
                Button,
                { tone: 'primary', size: 'sm', disabled: busy, onClick: function () { runSurf('all'); } },
                busy ? '刷网中…' : '一键刷 B站+抖音'
              ),
              h(
                Button,
                { size: 'sm', disabled: busy, onClick: function () { runSurf('bilibili'); } },
                '只刷 B站热门'
              ),
              h(
                Button,
                { size: 'sm', disabled: busy, onClick: function () { runSurf('douyin_hot'); } },
                '只刷抖音热榜'
              ),
              h(
                Button,
                { size: 'sm', disabled: busy, onClick: function () { runSurf('chrome_tab'); } },
                '吸一口 Chrome 当前视频神评'
              )
            )
          },
          h(
            Row,
            { label: '累计吸收状态' },
            h(Tag, { tone: 'ok' }, '社区样本 ' + samples.length + ' / 24'),
            h(Tag, { tone: 'accent' }, '48h 热梗 ' + trends.length + ' 条'),
            h(Tag, null, '累计刷网 ' + (sState.totalRuns || 0) + ' 次'),
            h(Tag, null, '上次更新：' + (sState.lastRunAt ? fmtTime(sState.lastRunAt) : '尚未执行')),
            sState.lastError && h(Tag, { tone: 'warn' }, '提示：' + sState.lastError)
          ),
          h(
            Row,
            {
              label: '刷指定 B 站视频 (BV 号)',
              help: '直接输入任意 B站 BV 号（如 BV1xx...），读取该视频的公开弹幕和热评来养特定领域人味'
            },
            h(Input, {
              value: bvid,
              mono: true,
              width: '210px',
              placeholder: 'BV1...',
              onChange: function (v) { setBvid(v); }
            }),
            h(
              Button,
              {
                size: 'sm',
                disabled: busy || !String(bvid || '').trim(),
                onClick: function () { runSurf('bilibili', String(bvid || '').trim()); }
              },
              '读取该视频弹幕与热评'
            )
          ),
          h(
            Row,
            { label: '冲浪数据源与注入开关' },
            h('span', { className: 'fc-row-help' }, '定时自动冲浪'),
            h(Switch, { label: '定时自动冲浪', checked: form.enabled, onChange: function (v) { setForm(Object.assign({}, form, { enabled: v })); } }),
            h('span', { className: 'fc-row-help' }, 'Chrome 标签页读取'),
            h(Switch, { label: 'Chrome 标签页读取', checked: form.enableChromeTabRead, onChange: function (v) { setForm(Object.assign({}, form, { enableChromeTabRead: v })); } }),
            h('span', { className: 'fc-row-help' }, 'B站热门+弹幕'),
            h(Switch, { checked: form.enableBilibili, onChange: function (v) { setForm(Object.assign({}, form, { enableBilibili: v })); } }),
            h('span', { className: 'fc-row-help' }, '抖音公开热榜'),
            h(Switch, { checked: form.enableDouyinHot, onChange: function (v) { setForm(Object.assign({}, form, { enableDouyinHot: v })); } }),
            h('span', { className: 'fc-row-help' }, '注入语感到双端对话'),
            h(Switch, { checked: form.injectIntoChat, onChange: function (v) { setForm(Object.assign({}, form, { injectIntoChat: v })); } }),
            h('span', { className: 'fc-row-help' }, '命中热梗才提(不硬播新闻)'),
            h(Switch, { checked: form.injectTrendsOnMatch, onChange: function (v) { setForm(Object.assign({}, form, { injectTrendsOnMatch: v })); } })
          ),
          h(
            Row,
            {
              label: '刷新间隔(小时) / 单轮视频数 / B站兴趣关键词',
              help: '关键词可填：搞笑, 游戏, 生活, 科技（留空则抓全站综合热门）'
            },
            h(Input, {
              value: form.autoRefreshHours,
              mono: true,
              width: '64px',
              onChange: function (v) { setForm(Object.assign({}, form, { autoRefreshHours: v })); }
            }),
            h(Input, {
              value: form.maxVideosPerRun,
              mono: true,
              width: '64px',
              onChange: function (v) { setForm(Object.assign({}, form, { maxVideosPerRun: v })); }
            }),
            h(Input, {
              value: form.biliCategories,
              width: '220px',
              placeholder: '生活, 搞笑, 游戏（可选）',
              onChange: function (v) { setForm(Object.assign({}, form, { biliCategories: v })); }
            }),
            h(Button, { size: 'sm', tone: 'primary', disabled: busy, onClick: saveConfig }, '保存冲浪配置')
          )
        ),
        h(
          Group,
          {
            title: '手动投喂神评 / 弹幕语料（每行一条）',
            desc: '平时刷手机看到绝妙的神评论、弹幕吐槽或抖音段子，可直接复制粘贴多行丢给小鱼净水消化（自动过滤广告/求三连/套话）',
            collapsible: true,
            defaultOpen: false,
            badge: '手工投喂'
          },
          h(
            Row,
            { label: '来源与可选热梗标题' },
            h(Select, {
              value: manualPlatform,
              options: [
                { value: 'bilibili', label: 'B站评论 / 弹幕' },
                { value: 'douyin', label: '抖音评论 / 段子' }
              ],
              onChange: function (v) { setManualPlatform(v); }
            }),
            h(Input, {
              value: manualTitle,
              width: '260px',
              placeholder: '可选：这视频聊啥梗/主题',
              onChange: function (v) { setManualTitle(v); }
            }),
            h(Button, { size: 'sm', tone: 'primary', disabled: busy, onClick: submitManual }, '投喂并提炼')
          ),
          h(
            Row,
            { stack: true, label: '粘贴内容（支持一次多行，短中长混着来效果最佳）' },
            h('textarea', {
              className: 'fc-input',
              rows: 4,
              style: { width: '100%', minHeight: '88px', resize: 'vertical' },
              value: manualText,
              placeholder: '每行一条弹幕或评论，例如：\n这波属实把我看傻了\n不是哥们你这操作看着像拿脚搓出来的哈哈哈哈',
              onChange: function (e) { setManualText(e && e.target ? e.target.value : ''); }
            })
          )
        ),
        h(
          Group,
          {
            title: '近期热梗见闻 (' + trends.length + ') 与网感样本池 (' + samples.length + ' / 24)',
            extra: samples.length > 0 &&
              h(
                Button,
                {
                  size: 'sm',
                  tone: 'danger',
                  onClick: function () {
                    api('/learning/social/samples/delete', { method: 'POST', body: { clearAll: true } }).then(function (r) {
                      if (r && r.ok) {
                        props.toast('已清空社区网感样本');
                        loadStatus();
                      }
                    });
                  }
                },
                '清空样本'
              )
          },
          trends.length > 0 &&
            h(
              Row,
              { stack: true, label: '48 小时内刷到的热梗（对话聊到相关词才自然接茬）' },
              h(
                'div',
                { className: 'fc-row-ctrl', style: { flexWrap: 'wrap' } },
                trends.map(function (tr, i) {
                  return h(
                    Tag,
                    { key: 'tr-' + i, tone: tr.platform === 'douyin' ? 'accent' : 'ok' },
                    (tr.platform === 'douyin' ? '[抖] ' : '[B] ') + tr.title + (tr.tidbit ? ' · ' + tr.tidbit : '')
                  );
                })
              )
            ),
          samples.length === 0
            ? h('div', { className: 'fc-row-help' }, '暂无 B站/抖音 网感样本，点击右上角「一键刷 B站+抖音」或手动投喂几条试试。')
            : h(
                'div',
                { className: 'fc-list' },
                samples.map(function (sp, idx) {
                  return h(
                    'div',
                    { key: 'ss-' + idx, className: 'fc-item' },
                    h(
                      'div',
                      { className: 'fc-item-head' },
                      h('span', null, sp.text),
                      h(
                        'div',
                        { className: 'fc-row-ctrl' },
                        h(Tag, { tone: sp.platform === 'douyin' ? 'accent' : 'ok' }, sp.platform === 'douyin' ? '抖音' : 'B站'),
                        h(Tag, null, sp.bucket || 'medium'),
                        h(
                          Button,
                          {
                            size: 'sm',
                            onClick: function () {
                              api('/learning/social/samples/delete', { method: 'POST', body: { index: idx } }).then(function (r) {
                                if (r && r.ok) loadStatus();
                              });
                            }
                          },
                          '删'
                        )
                      )
                    )
                  );
                })
              ),
          recentRuns.length > 0 &&
            h(
              Row,
              { stack: true, label: '最近冲浪记录' },
              h(
                'div',
                { className: 'fc-list' },
                recentRuns.slice(0, 5).map(function (rr) {
                  return h(
                    'div',
                    { key: rr.id, className: 'fc-item' },
                    h(
                      'div',
                      { className: 'fc-row-help' },
                      fmtTime(rr.at) + ' · ' + (rr.source || 'all') +
                        (rr.ok ? ' · 成功' : ' · 未抓全') +
                        ' · 干净语料 ' + (rr.cleanCount || 0) +
                        ' · 样本+' + (rr.addedSamples || 0) +
                        ' · 热梗+' + (rr.addedTrends || 0) +
                        (rr.error ? ' · ' + rr.error : '')
                    )
                  );
                })
              )
            )
        )
      );
    }

    function ProactiveTab(props) {
      var cfgPro = (props.config && props.config.proactive) || {};
      var qq = (props.config && props.config.qq) || {};
      var alarmStatus = { active: '待触发', paused: '已暂停', done: '已完成', cancelled: '已取消' };
      var alarmKind = { once: '单次', daily: '每日', interval: '周期' };
      function alarmNote(a) {
        if (a.status !== 'paused' && a.status !== 'active') return '';
        if (!/^(?:private|group):[^:\s]+$/.test(a.channel_id)) return '此目标没有投递通道，桌面会话暂不支持主动提醒。';
        if (a.status !== 'paused') return '';
        if (a.unanswered_count >= Math.max(1, Number(cfgPro.maxUnansweredBackoff || 2))) {
          return '连续未回次数已达当前阈值。' + (a.kind === 'once' ? '' : '收到该会话的回复后可恢复。');
        }
        return '送达情况未知，可能仍在处理。请先核对聊天记录，避免重复设定。';
      }
      var pState = React.useState({
        enabled: Boolean(cfgPro.enabled),
        dailyCap: String(valueOr(cfgPro.dailyCap, 3)),
        maxUnansweredBackoff: String(valueOr(cfgPro.maxUnansweredBackoff, 2))
      });
      var proCfg = pState[0];
      var setProCfg = pState[1];
      React.useEffect(
        function () {
          setProCfg({
            enabled: Boolean(cfgPro.enabled),
            dailyCap: String(valueOr(cfgPro.dailyCap, 3)),
            maxUnansweredBackoff: String(valueOr(cfgPro.maxUnansweredBackoff, 2))
          });
        },
        [cfgPro.enabled, cfgPro.dailyCap, cfgPro.maxUnansweredBackoff]
      );

      var aState = React.useState([]);
      var alarms = aState[0];
      var setAlarms = aState[1];
      var rState = React.useState([]);
      var reqs = rState[0];
      var setReqs = rState[1];
      var dState = React.useState({ channelId: '', title: '', prompt: '', kind: 'once', delayMin: '15' });
      var creating = React.useState(false);
      var draft = dState[0];
      var setDraft = dState[1];

      function load() {
        api('/proactive/alarms').then(function (r) {
          if (r && r.ok) setAlarms(r.alarms || []);
        });
        api('/qq/requests').then(function (r) {
          if (r && r.ok) setReqs(r.pending || []);
        });
      }
      React.useEffect(load, []);

      var proStat = (props.status && props.status.proactive) || {};

      return h(
        React.Fragment,
        null,
        h(
          Group,
          {
            title: '主动唤醒总策略与每日限额',
            desc: '只有打开总开关，设定好的闹钟才会受静默时段与冷场退避保护自动触发',
            collapsible: true,
            defaultOpen: false,
            badge: '每日限额与开关',
            extra: h(Tag, { tone: proCfg.enabled ? 'ok' : 'warn' }, '今日已主动 ' + (proStat.dailySent || 0) + ' / ' + proCfg.dailyCap)
          },
          h(
            Row,
            { label: '启用主动唤醒 (proactive.enabled) · 每日上限 / 连续未回暂停' },
            h(Switch, {
              checked: proCfg.enabled,
              onChange: function (v) { setProCfg(Object.assign({}, proCfg, { enabled: v })); }
            }),
            h(Input, {
              value: proCfg.dailyCap,
              mono: true,
              width: '80px',
              placeholder: '每日上限',
              onChange: function (v) { setProCfg(Object.assign({}, proCfg, { dailyCap: v })); }
            }),
            h(Input, {
              value: proCfg.maxUnansweredBackoff,
              mono: true,
              width: '80px',
              placeholder: '冷场次数',
              onChange: function (v) { setProCfg(Object.assign({}, proCfg, { maxUnansweredBackoff: v })); }
            }),
            h(
              Button,
              {
                size: 'sm',
                tone: 'primary',
                onClick: function () {
                  props.onSaveConfig(
                    {
                      proactive: {
                        enabled: proCfg.enabled,
                        dailyCap: Math.max(1, Number(proCfg.dailyCap) || 3),
                        maxUnansweredBackoff: Math.max(1, Number(proCfg.maxUnansweredBackoff) || 2)
                      }
                    },
                    '主动唤醒总配置已保存'
                  );
                }
              },
              '保存唤醒策略'
            )
          )
        ),
        h(
          Group,
          {
            title: '主动唤醒闹钟与冷场退避',
            desc: '仅支持 QQ 主人私聊和群聊，桌面会话暂不支持主动提醒。' +
              (cfgPro.enabled === false ? '主动唤醒已关闭，队列暂不执行。' : '') +
              (qq.enabled === false ? 'QQ 通道已关闭。' : ''),
            extra: h(Button, { size: 'sm', onClick: load }, '刷新')
          },
          h(
            Row,
            { stack: true, label: '新建提醒', help: '目标请填 private:主人QQ号 或 group:群号。时间为距首次提醒的分钟数，周期提醒也按此间隔执行。' },
            h(
              'div',
              { className: 'fc-row-ctrl', style: { width: '100%' } },
              h(Input, {
                value: draft.channelId,
                mono: true,
                width: '210px',
                placeholder: 'private:QQ号 或 group:群号',
                onChange: function (v) {
                  setDraft(Object.assign({}, draft, { channelId: v }));
                }
              }),
              h(Input, {
                value: draft.title,
                width: '160px',
                placeholder: '标题，如：叫主人喝水',
                onChange: function (v) {
                  setDraft(Object.assign({}, draft, { title: v }));
                }
              }),
              h(Select, {
                value: draft.kind,
                width: '110px',
                options: [
                  { value: 'once', label: '单次 once' },
                  { value: 'daily', label: '每日 daily' },
                  { value: 'interval', label: '周期 interval' }
                ],
                onChange: function (v) {
                  setDraft(Object.assign({}, draft, { kind: v }));
                }
              }),
              h(Input, {
                value: draft.delayMin,
                mono: true,
                width: '100px',
                placeholder: '分钟后',
                onChange: function (v) {
                  setDraft(Object.assign({}, draft, { delayMin: v }));
                }
              })
            ),
            h(Input, {
              value: draft.prompt,
              placeholder: '唤醒触发时让小鱼主动说的提示词…',
              onChange: function (v) {
                setDraft(Object.assign({}, draft, { prompt: v }));
              }
            }),
            h(
              Button,
              {
                tone: 'primary',
                size: 'sm',
                disabled: creating[0],
                onClick: function () {
                  var channelId = draft.channelId.trim();
                  var master = String(qq.masterQqUin || '').trim();
                  if (!/^(?:private|group):\d+$/.test(channelId)) return props.toast('请填写 QQ 目标，格式为 private:QQ号 或 group:群号', 'err');
                  if (channelId.indexOf('private:') === 0 && (!master || channelId !== 'private:' + master)) {
                    return props.toast('私聊目标须与已配置的主人 QQ 一致', 'err');
                  }
                  var title = draft.title.trim();
                  var prompt = draft.prompt.trim();
                  if (!prompt && !title) return props.toast('请填写标题或提醒内容', 'err');
                  var mins = Number(draft.delayMin);
                  var nextAt = Date.now() + mins * 60000;
                  if (mins < 1 || !Number.isFinite(new Date(nextAt).getTime())) return props.toast('请填写有效的分钟数，至少 1 分钟', 'err');
                  creating[1](true);
                  api('/proactive/alarms', {
                    method: 'POST',
                    body: {
                      channelId: channelId,
                      title: title || '主动提醒',
                      prompt: prompt || title,
                      kind: draft.kind,
                      nextAt: nextAt,
                      intervalMs: draft.kind === 'interval' ? mins * 60000 : 0
                    }
                  }).then(function (r) {
                    if (r && r.ok) {
                      setDraft(function (current) {
                        return current === draft ? Object.assign({}, draft, { title: '', prompt: '' }) : current;
                      });
                      props.toast('提醒已加入队列' + (cfgPro.enabled && qq.enabled ? '' : '，启用主动唤醒和 QQ 后才能投递'));
                      load();
                    } else {
                      props.toast((r && r.error) || '创建结果未知，请先刷新核对', 'err');
                    }
                  }).catch(function () {
                    props.toast('创建结果未知，请先刷新核对', 'err');
                  }).finally(function () { creating[1](false); });
                }
              },
              '设定闹钟'
            ),
            alarms.length === 0
              ? h('div', { className: 'fc-empty', style: { width: '100%' } }, '暂无闹钟记录')
              : h(
                  'div',
                  { className: 'fc-list', style: { width: '100%' } },
                  alarms.map(function (a) {
                    var note = alarmNote(a);
                    return h(
                      'div',
                      { key: a.id, className: 'fc-item', style: { overflowWrap: 'anywhere' } },
                      h(
                        'div',
                        { className: 'fc-item-head' },
                        h(
                          'div',
                          { className: 'fc-row-ctrl' },
                          h('strong', null, a.title),
                          h(Tag, { tone: a.status === 'paused' ? 'warn' : a.status === 'cancelled' ? 'default' : 'ok' }, alarmStatus[a.status] || a.status),
                          h(Tag, { tone: 'accent' }, alarmKind[a.kind] || a.kind),
                          h(Tag, { tone: 'default' }, a.channel_id)
                        ),
                        (a.status === 'active' || a.status === 'paused') &&
                          h(
                            Button,
                            {
                              size: 'sm',
                              onClick: function () {
                                api('/proactive/alarms/' + encodeURIComponent(a.id), { method: 'DELETE' }).then(function (r) {
                                  if (r && r.ok && r.cancelled) props.toast('已取消后续提醒');
                                  else props.toast('未确认取消，请刷新核对', 'err');
                                  load();
                                });
                              }
                            },
                            '取消'
                          )
                      ),
                      a.prompt !== a.title && h('div', { className: 'fc-row-help' }, a.prompt),
                      note && h('div', { className: 'fc-row-help' }, note),
                      h(
                        'div',
                        { className: 'fc-row-help fc-mono' },
                        (a.status === 'active' ? '下次 ' : '原定 ') + fmtTime(a.next_at) + ' · 连续未回 ' + (a.unanswered_count || 0) + ' 次'
                      )
                    );
                  })
                )
          )
        ),
        h(
          Group,
          { title: '待处理 QQ 加好友 / 加群申请 (' + reqs.length + ')', collapsible: true, defaultOpen: false, badge: reqs.length + ' 条待审' },
          reqs.length === 0
            ? h('div', { className: 'fc-empty' }, '暂无待审批 QQ 请求')
            : h(
                'div',
                { className: 'fc-list' },
                reqs.map(function (reqItem) {
                  var flag = reqItem.flag || '';
                  return h(
                    'div',
                    { key: flag, className: 'fc-item' },
                    h(
                      'div',
                      { className: 'fc-item-head' },
                      h('strong', null, reqItem.kind === 'request_group' ? '加群申请' : '好友申请'),
                      h(
                        'div',
                        { className: 'fc-row-ctrl' },
                        h(
                          Button,
                          {
                            tone: 'primary',
                            size: 'sm',
                            onClick: function () {
                              api('/qq/requests/handle', { method: 'POST', body: { flag: flag, approve: true } }).then(function (r) {
                                props.toast(r && r.ok ? '已同意申请' : r.error || '操作失败', r && r.ok ? 'ok' : 'err');
                                load();
                              });
                            }
                          },
                          '同意'
                        ),
                        h(
                          Button,
                          {
                            tone: 'danger',
                            size: 'sm',
                            onClick: function () {
                              api('/qq/requests/handle', { method: 'POST', body: { flag: flag, approve: false } }).then(function (r) {
                                props.toast(r && r.ok ? '已拒绝申请' : r.error || '操作失败', r && r.ok ? 'ok' : 'err');
                                load();
                              });
                            }
                          },
                          '拒绝'
                        )
                      )
                    ),
                    h(
                      'div',
                      { className: 'fc-row-help' },
                      '申请人 QQ：' + (reqItem.userId || '未知') +
                        (reqItem.groupId ? ' · 目标群：' + reqItem.groupId : '') +
                        (reqItem.comment ? ' · 验证消息：' + reqItem.comment : '')
                    )
                  );
                })
              )
        )
      );
    }

    function HardwareRecommendPanel(props) {
      var hwState = React.useState(null);
      var hwData = hwState[0];
      var setHwData = hwState[1];
      var hwBusyState = React.useState(false);
      var hwBusy = hwBusyState[0];
      var setHwBusy = hwBusyState[1];
      var selState = React.useState({ imageId: '', ttsId: '', sttId: '' });
      var selectedIds = selState[0];
      var setSelectedIds = selState[1];
      var previewState = React.useState(false);
      var showPrompt = previewState[0];
      var setShowPrompt = previewState[1];
      var copiedState = React.useState(false);
      var copied = copiedState[0];
      var setCopied = copiedState[1];

      function scanHw(forceRefresh, overrideIds) {
        setHwBusy(true);
        var ids = overrideIds || selectedIds;
        var q = [];
        if (forceRefresh) q.push('refresh=1');
        if (ids.imageId) q.push('imageId=' + encodeURIComponent(ids.imageId));
        if (ids.ttsId) q.push('ttsId=' + encodeURIComponent(ids.ttsId));
        if (ids.sttId) q.push('sttId=' + encodeURIComponent(ids.sttId));
        api('/media/hardware' + (q.length ? '?' + q.join('&') : ''))
          .then(function (r) {
            if (r && r.ok) setHwData(r);
          })
          .finally(function () { setHwBusy(false); });
      }
      React.useEffect(function () { scanHw(false); }, []);

      var hw = (hwData && hwData.hardware) || null;
      var rec = (hwData && hwData.recommendations) || null;
      var prompts = (hwData && hwData.prompts) || null;
      var isImage = props.mode === 'image';
      var imageList = (rec && rec.image) || [];
      var ttsList = (rec && rec.voice && rec.voice.tts) || [];
      var sttList = (rec && rec.voice && rec.voice.stt) || [];
      var activePromptObj = prompts ? (isImage ? prompts.image : prompts.voice) : null;
      var activePromptText = (activePromptObj && activePromptObj.prompt) || '';

      function markCopied(okMsg) {
        setCopied(true);
        setTimeout(function () { setCopied(false); }, 2000);
        if (typeof props.toast === 'function') props.toast(okMsg, 'ok');
      }

      function fallbackCopy(text) {
        if (typeof document === 'undefined' || !document.body) return false;
        try {
          var ta = document.createElement('textarea');
          ta.value = text;
          ta.setAttribute('readonly', '');
          ta.style.position = 'fixed';
          ta.style.top = '-9999px';
          ta.style.left = '-9999px';
          document.body.appendChild(ta);
          ta.select();
          var ok = document.execCommand('copy');
          document.body.removeChild(ta);
          return Boolean(ok);
        } catch (_e) {
          return false;
        }
      }

      function copyInstallPrompt() {
        if (!activePromptText) {
          if (typeof props.toast === 'function') props.toast('硬件尚未扫描完成，请稍候重试', 'warn');
          return;
        }
        var okMsg = isImage
          ? '已复制「生图环境与推荐底模」安装提示词（优先国内源），请直接粘贴发给 DSH'
          : '已复制「语音 TTS/STT」安装提示词（优先国内源），请直接粘贴发给 DSH';
        if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(activePromptText).then(
            function () { markCopied(okMsg); },
            function () {
              if (fallbackCopy(activePromptText)) markCopied(okMsg);
              else {
                setShowPrompt(true);
                if (typeof props.toast === 'function') props.toast('剪贴板写入受限，已展开提示词文本框供手动全选复制', 'warn');
              }
            }
          );
          return;
        }
        if (fallbackCopy(activePromptText)) {
          markCopied(okMsg);
        } else {
          setShowPrompt(true);
          if (typeof props.toast === 'function') props.toast('剪贴板不可用，已展开提示词文本框供手动复制', 'warn');
        }
      }

      function applyRecommendation(item, label, slot) {
        if (!item || !item.applyPatch || !props.onSaveConfig) return;
        props.onSaveConfig({ media: item.applyPatch }, '已采纳推荐配置：' + (label || item.name));
        if (typeof props.onApplied === 'function') props.onApplied(item.applyPatch);
        var nextIds = Object.assign({}, selectedIds);
        if (slot === 'image') nextIds.imageId = item.id;
        else if (slot === 'tts') nextIds.ttsId = item.id;
        else if (slot === 'stt') nextIds.sttId = item.id;
        setSelectedIds(nextIds);
        scanHw(false, nextIds);
      }

      return h(
        Group,
        {
          title: '系统硬件自动扫描与模型推荐（' + (isImage ? '生图底模' : '语音 TTS / STT') + '）',
          desc: hw ? (rec && rec.vramCoopTip ? rec.vramCoopTip : '基于本机 CPU / 内存 / 显卡与显存自动匹配最佳本地或远程方案') : '正在探测当前硬件算力档位…',
          collapsible: true,
          defaultOpen: false,
          badge: '硬件自检与国内源部署',
          extra: h(
            'div',
            { className: 'fc-row-ctrl' },
            h(
              Button,
              {
                size: 'sm',
                tone: 'primary',
                disabled: hwBusy || !activePromptText,
                onClick: copyInstallPrompt
              },
              copied ? '已复制 ✓' : (isImage ? '复制生图安装提示词' : '复制语音安装提示词')
            ),
            h(
              Button,
              {
                size: 'sm',
                disabled: hwBusy,
                onClick: function () { scanHw(true); }
              },
              hwBusy ? '扫描中…' : '重新扫描硬件'
            )
          )
        },
        hw &&
          h(
            Row,
            { label: '本机硬件配置摘要' },
            h(Tag, null, (hw.platform && hw.platform.label) || '未知系统'),
            h(Tag, null, (hw.cpuCores || '?') + ' 核 CPU · RAM ' + (hw.totalRamGb || '?') + ' GB'),
            h(Tag, { tone: hw.vramGb >= 12 ? 'ok' : (hw.vramGb >= 6 ? 'accent' : 'warn') }, ((hw.primaryGpu && hw.primaryGpu.name) || 'CPU') + (hw.vramGb > 0 ? ' · ' + hw.vramGb + ' GB VRAM' : '')),
            h(Tag, { tone: 'accent' }, (rec && rec.tierLabel) || hw.tier)
          ),
        isImage &&
          imageList.length > 0 &&
          h(
            Row,
            { stack: true, label: '推荐生图底模方案（点击一键填入配置）' },
            h(
              'div',
              { className: 'fc-list' },
              imageList.map(function (it) {
                return h(
                  'div',
                  { key: it.id, className: 'fc-item' },
                  h(
                    'div',
                    { className: 'fc-item-head' },
                    h(
                      'div',
                      { className: 'fc-row-ctrl' },
                      h('strong', null, it.name),
                      h(Tag, { tone: it.fit === 'best' ? 'ok' : 'accent' }, it.fit === 'best' ? '最匹配推荐' : '兼容可选'),
                      it.minVramGb > 0 ? h(Tag, null, '建议 ≥' + it.minVramGb + 'GB') : null,
                      it.estSpeed ? h(Tag, null, it.estSpeed) : null
                    ),
                    h(
                      Button,
                      {
                        size: 'sm',
                        tone: it.fit === 'best' ? 'primary' : 'default',
                        onClick: function () { applyRecommendation(it, it.name, 'image'); }
                      },
                      '一键采纳配置'
                    )
                  ),
                  h('div', { className: 'fc-row-help' }, it.reason + (it.applyPatch && it.applyPatch.comfy && it.applyPatch.comfy.unet ? ' · 模型文件: ' + it.applyPatch.comfy.unet : ''))
                );
              })
            )
          ),
        !isImage &&
          ttsList.length > 0 &&
          h(
            Row,
            { stack: true, label: '推荐语音合成 (TTS) 模型' },
            h(
              'div',
              { className: 'fc-list' },
              ttsList.map(function (it) {
                return h(
                  'div',
                  { key: 'tts-' + it.id, className: 'fc-item' },
                  h(
                    'div',
                    { className: 'fc-item-head' },
                    h(
                      'div',
                      { className: 'fc-row-ctrl' },
                      h('strong', null, it.name),
                      h(Tag, { tone: it.fit === 'best' ? 'ok' : 'accent' }, it.fit === 'best' ? '首选' : '备选'),
                      h(Tag, null, it.estVramGb > 0 ? '约 ' + it.estVramGb + 'GB 显存' : 'CPU / 远端零显存')
                    ),
                    h(
                      Button,
                      {
                        size: 'sm',
                        tone: it.fit === 'best' ? 'primary' : 'default',
                        onClick: function () { applyRecommendation(it, it.name, 'tts'); }
                      },
                      '采纳 TTS 模型'
                    )
                  ),
                  h('div', { className: 'fc-row-help' }, it.reason)
                );
              })
            )
          ),
        !isImage &&
          sttList.length > 0 &&
          h(
            Row,
            { stack: true, label: '推荐语音识别 (STT) 模型' },
            h(
              'div',
              { className: 'fc-list' },
              sttList.map(function (it) {
                return h(
                  'div',
                  { key: 'stt-' + it.id, className: 'fc-item' },
                  h(
                    'div',
                    { className: 'fc-item-head' },
                    h(
                      'div',
                      { className: 'fc-row-ctrl' },
                      h('strong', null, it.name),
                      h(Tag, { tone: it.fit === 'best' ? 'ok' : 'accent' }, it.fit === 'best' ? '首选' : '备选'),
                      h(Tag, null, it.estVramGb > 0 ? '约 ' + it.estVramGb + 'GB 显存' : 'CPU / 远端零显存')
                    ),
                    h(
                      Button,
                      {
                        size: 'sm',
                        tone: it.fit === 'best' ? 'primary' : 'default',
                        onClick: function () { applyRecommendation(it, it.name, 'stt'); }
                      },
                      '采纳 STT 模型'
                    )
                  ),
                  h('div', { className: 'fc-row-help' }, it.reason)
                );
              })
            )
          ),
        activePromptText &&
          h(
            Row,
            {
              stack: true,
              label: isImage ? '一键让 DSH 帮安装生图环境与模型（优先国内源）' : '一键让 DSH 帮安装本地语音 TTS/STT（优先国内源）',
              help: '已按本机探测到的系统、CPU、内存、显卡/显存、算力档位与选中模型自动填入全部字段；复制后直接发送给 DSH 即可按魔搭 / HF-Mirror / 清华源顺序自动安装'
            },
            h(
              'div',
              { className: 'fc-row-ctrl' },
              h(
                Button,
                {
                  size: 'sm',
                  tone: 'primary',
                  onClick: copyInstallPrompt
                },
                copied ? '已复制 ✓ 可直接发给 DSH' : '一键复制安装提示词'
              ),
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () { setShowPrompt(!showPrompt); }
                },
                showPrompt ? '收起提示词预览' : '展开查看已填字段'
              ),
              h(Tag, { tone: 'ok' }, '优先国内源 · 魔搭 / HF-Mirror / 清华源'),
              activePromptObj && (isImage ? activePromptObj.modelName : (activePromptObj.ttsModel || activePromptObj.sttModel)) &&
                h(
                  Tag,
                  { tone: 'accent' },
                  isImage
                    ? '当前目标：' + (activePromptObj.unet || activePromptObj.modelName)
                    : '当前目标：' + [activePromptObj.ttsModel, activePromptObj.sttModel].filter(Boolean).join(' + ')
                )
            ),
            showPrompt &&
              h('textarea', {
                className: 'fc-area fc-mono',
                readOnly: true,
                rows: 14,
                value: activePromptText,
                onFocus: function (e) { e.target && e.target.select && e.target.select(); }
              })
          )
      );
    }

    function ComfyImageTab(props) {
      var mState = React.useState(null);
      var mediaStatus = mState[0];
      var setMediaStatus = mState[1];
      var cfgComfy = (props.config && props.config.media && props.config.media.comfy) || {};
      var cState = React.useState({
        enabled: cfgComfy.enabled !== false,
        autoStart: cfgComfy.autoStart !== false,
        baseURL: cfgComfy.baseURL || 'http://127.0.0.1:8188',
        unet: cfgComfy.unet || 'Wild_Krea-2-turbo_NSFW-w4a8_int8.safetensors'
      });
      var comfyCfg = cState[0];
      var setComfyCfg = cState[1];
      React.useEffect(
        function () {
          setComfyCfg({
            enabled: cfgComfy.enabled !== false,
            autoStart: cfgComfy.autoStart !== false,
            baseURL: cfgComfy.baseURL || 'http://127.0.0.1:8188',
            unet: cfgComfy.unet || 'Wild_Krea-2-turbo_NSFW-w4a8_int8.safetensors'
          });
        },
        [cfgComfy.enabled, cfgComfy.autoStart, cfgComfy.baseURL, cfgComfy.unet]
      );

      var genDraftState = React.useState({
        variant: 'krea2',
        style: 'watercolor',
        useXiaoyuLora: true,
        seed: '',
        prompt: '穿着米白色针织开衫在窗边喝热茶，柔和晨光，透明水彩氛围'
      });
      var genDraft = genDraftState[0];
      var setGenDraft = genDraftState[1];
      var busyState = React.useState(false);
      var busy = busyState[0];
      var setBusy = busyState[1];
      var resState = React.useState(null);
      var genResult = resState[0];
      var setGenResult = resState[1];
      var nonceState = React.useState(0);
      var previewNonce = nonceState[0];
      var setPreviewNonce = nonceState[1];

      function load() {
        api('/media/status').then(function (r) {
          if (r && r.ok) setMediaStatus(r);
        });
      }
      React.useEffect(load, []);

      var probe = (mediaStatus && mediaStatus.comfy && mediaStatus.comfy.probe) || {};
      var previewName = genResult && (genResult.savedFileName || genResult.fileName);

      return h(
        React.Fragment,
        null,
        h(HardwareRecommendPanel, {
          mode: 'image',
          toast: props.toast,
          onSaveConfig: props.onSaveConfig,
          onApplied: function (patch) {
            if (patch && patch.comfy) setComfyCfg(Object.assign({}, comfyCfg, patch.comfy));
          }
        }),
        h(
          Group,
          {
            title: 'ComfyUI 8188 本地生图与显存协同',
            desc: '生成前会自动请求 TTS 9881 释放显存，避免 ROCm/CUDA 抢占爆显存',
            collapsible: true,
            defaultOpen: false,
            badge: probe.ok ? '8188 在线' : '端点配置',
            extra: h(
              'div',
              { className: 'fc-row-ctrl' },
              h(State, { tone: probe.ok ? 'ok' : 'warn', label: probe.ok ? '8188 在线' : probe.error || '未连接' }),
              h(Button, { size: 'sm', onClick: load }, '探活')
            )
          },
          h(
            Row,
            { label: '启用本地生图 / 按需自动拉起' },
            h('span', { className: 'fc-row-help' }, '启用'),
            h(Switch, {
              checked: comfyCfg.enabled,
              onChange: function (v) {
                setComfyCfg(Object.assign({}, comfyCfg, { enabled: v }));
              }
            }),
            h('span', { className: 'fc-row-help' }, '自动拉起'),
            h(Switch, {
              checked: comfyCfg.autoStart,
              onChange: function (v) {
                setComfyCfg(Object.assign({}, comfyCfg, { autoStart: v }));
              }
            }),
            h(Input, {
              value: comfyCfg.baseURL,
              mono: true,
              width: '200px',
              onChange: function (v) {
                setComfyCfg(Object.assign({}, comfyCfg, { baseURL: v }));
              }
            }),
            h(Input, {
              value: comfyCfg.unet,
              mono: true,
              width: '230px',
              placeholder: '底模文件名 (unet)',
              onChange: function (v) {
                setComfyCfg(Object.assign({}, comfyCfg, { unet: v }));
              }
            }),
            h(
              Button,
              {
                size: 'sm',
                tone: 'primary',
                onClick: function () {
                  props.onSaveConfig({ media: { comfy: comfyCfg } }, 'ComfyUI 配置已保存');
                }
              },
              '保存配置'
            )
          ),
          h(
            Row,
            { label: '显存互让控制' },
            h(
              Button,
              {
                size: 'sm',
                onClick: function () {
                  api('/media/vram/unload-tts', { method: 'POST' }).then(function (r) {
                    props.toast(r && r.ok ? '已请求 9881 卸载 TTS 显存' : (r && r.error) || '卸载失败', r && r.ok ? 'ok' : 'err');
                  });
                }
              },
              '让出 9881 语音显存'
            ),
            h(
              Button,
              {
                size: 'sm',
                onClick: function () {
                  api('/media/vram/free-comfy', { method: 'POST' }).then(function (r) {
                    props.toast(r && r.ok ? '已释放 8188 显存' : (r && r.error) || '释放失败', r && r.ok ? 'ok' : 'err');
                  });
                }
              },
              '释放 8188 ComfyUI 显存'
            )
          )
        ),
        h(
          Group,
          { title: '在线试生图工作台', desc: '选择 Krea2 立绘或 Q 版 Chibi 模型直接出图并同源预览' },
          h(
            Row,
            { label: '工作流与画风' },
            h(Seg, {
              value: genDraft.variant,
              options: [
                { value: 'krea2', label: 'Flux Krea2 立绘' },
                { value: 'chibi', label: 'Chibi Q 版' }
              ],
              onChange: function (v) {
                setGenDraft(Object.assign({}, genDraft, { variant: v }));
              }
            }),
            h(Seg, {
              value: genDraft.style,
              options: [
                { value: 'watercolor', label: '水彩 (watercolor)' },
                { value: 'cel', label: '赛璐璐 (cel)' }
              ],
              onChange: function (v) {
                setGenDraft(Object.assign({}, genDraft, { style: v }));
              }
            })
          ),
          h(
            Row,
            { label: '小鱼专属 LoRA / 固定种子' },
            h('span', { className: 'fc-row-help' }, '挂载小鱼 LoRA'),
            h(Switch, {
              checked: genDraft.useXiaoyuLora,
              onChange: function (v) {
                setGenDraft(Object.assign({}, genDraft, { useXiaoyuLora: v }));
              }
            }),
            h(Input, {
              value: genDraft.seed,
              mono: true,
              width: '160px',
              placeholder: '种子 seed（留空随机）',
              onChange: function (v) {
                setGenDraft(Object.assign({}, genDraft, { seed: v }));
              }
            })
          ),
          h(
            Row,
            { stack: true, label: '画面提示词 Prompt' },
            h(Area, {
              rows: 3,
              value: genDraft.prompt,
              onChange: function (v) {
                setGenDraft(Object.assign({}, genDraft, { prompt: v }));
              }
            }),
            h(
              Button,
              {
                tone: 'primary',
                disabled: busy,
                onClick: function () {
                  if (!genDraft.prompt.trim()) return;
                  setBusy(true);
                  var body = {
                    prompt: genDraft.prompt,
                    variant: genDraft.variant,
                    style: genDraft.style,
                    use_xiaoyu_lora: genDraft.useXiaoyuLora
                  };
                  if (String(genDraft.seed || '').trim()) {
                    body.seed = Number(genDraft.seed);
                  }
                  api('/media/image/generate', { method: 'POST', body: body })
                    .then(function (r) {
                      setGenResult(r);
                      if (r && r.ok) setPreviewNonce(Date.now());
                      props.toast(r && r.ok ? '图片生成完成' : (r && r.error) || '生成失败', r && r.ok ? 'ok' : 'err');
                    })
                    .finally(function () {
                      setBusy(false);
                    });
                }
              },
              busy ? '正在生成（可能需拉起模型）…' : '立即生成图片'
            )
          ),
          genResult &&
            h(
              'div',
              { className: 'fc-row fc-row-stack' },
              genResult.ok && previewName
                ? h(
                    'div',
                    { className: 'fc-preview-frame' },
                    h('img', {
                      className: 'fc-preview-img',
                      alt: 'ComfyUI 生成预览',
                      src: BASE + '/media/image/file?name=' + encodeURIComponent(previewName) + '&t=' + previewNonce
                    }),
                    h(
                      'div',
                      { className: 'fc-row-ctrl' },
                      h(Tag, { tone: 'ok' }, 'seed: ' + genResult.seed),
                      h(Tag, null, genResult.width + '×' + genResult.height),
                      h(Tag, null, fmtBytes(genResult.bytesLength)),
                      genResult.ttsUnloaded ? h(Tag, { tone: 'accent' }, '已协同卸载 TTS 显存') : null
                    )
                  )
                : h('pre', { className: 'fc-code' }, JSON.stringify(genResult, null, 2))
            )
        )
      );
    }

    function VoiceTab(props) {
      var mState = React.useState(null);
      var mediaStatus = mState[0];
      var setMediaStatus = mState[1];
      var cfgVoice = (props.config && props.config.media && props.config.media.voice) || {};
      var normSpeak = ['never', 'mirror', 'sometimes'].includes(cfgVoice.speak)
        ? cfgVoice.speak
        : cfgVoice.speak === false
          ? 'never'
          : 'sometimes';
      var vState = React.useState({
        enabled: cfgVoice.enabled !== false,
        speak: normSpeak,
        maxChars: String(cfgVoice.maxChars || 80),
        ttsPerDay: String(cfgVoice.ttsPerDay || 60),
        sttPerDay: String(cfgVoice.sttPerDay || 200),
        ttsBaseURL: cfgVoice.ttsBaseURL || 'http://127.0.0.1:9881',
        sttBaseURL: cfgVoice.sttBaseURL || 'http://127.0.0.1:9882',
        ttsVoice: cfgVoice.ttsVoice || 'dayu',
        ttsModel: cfgVoice.ttsModel || 'qwen3-tts-0.6b',
        sttModel: cfgVoice.sttModel || 'SenseVoiceSmall'
      });
      var voiceCfg = vState[0];
      var setVoiceCfg = vState[1];
      React.useEffect(
        function () {
          var nextSp = ['never', 'mirror', 'sometimes'].includes(cfgVoice.speak)
            ? cfgVoice.speak
            : cfgVoice.speak === false
              ? 'never'
              : 'sometimes';
          setVoiceCfg({
            enabled: cfgVoice.enabled !== false,
            speak: nextSp,
            maxChars: String(cfgVoice.maxChars || 80),
            ttsPerDay: String(cfgVoice.ttsPerDay || 60),
            sttPerDay: String(cfgVoice.sttPerDay || 200),
            ttsBaseURL: cfgVoice.ttsBaseURL || 'http://127.0.0.1:9881',
            sttBaseURL: cfgVoice.sttBaseURL || 'http://127.0.0.1:9882',
            ttsVoice: cfgVoice.ttsVoice || 'dayu',
            ttsModel: cfgVoice.ttsModel || 'qwen3-tts-0.6b',
            sttModel: cfgVoice.sttModel || 'SenseVoiceSmall'
          });
        },
        [cfgVoice.enabled, cfgVoice.speak, cfgVoice.maxChars, cfgVoice.ttsPerDay, cfgVoice.sttPerDay, cfgVoice.ttsBaseURL, cfgVoice.sttBaseURL, cfgVoice.ttsVoice, cfgVoice.ttsModel, cfgVoice.sttModel]
      );

      var testTextState = React.useState('主人早呀，今天也要记得按时吃饭哦。');
      var testText = testTextState[0];
      var setTestText = testTextState[1];
      var targetChanState = React.useState('');
      var targetChan = targetChanState[0];
      var setTargetChan = targetChanState[1];
      var testOutState = React.useState(null);
      var testOut = testOutState[0];
      var setTestOut = testOutState[1];

      function load() {
        api('/media/status').then(function (r) {
          if (r && r.ok) setMediaStatus(r);
        });
      }
      React.useEffect(load, []);

      var vInfo = (mediaStatus && mediaStatus.voice) || {};
      var ttsH = (vInfo.health && vInfo.health.tts) || {};
      var sttH = (vInfo.health && vInfo.health.stt) || {};

      return h(
        React.Fragment,
        null,
        h(HardwareRecommendPanel, {
          mode: 'voice',
          toast: props.toast,
          onSaveConfig: props.onSaveConfig,
          onApplied: function (patch) {
            if (patch && patch.voice) setVoiceCfg(Object.assign({}, voiceCfg, patch.voice));
          }
        }),
        h(
          Group,
          {
            title: 'Qwen3-TTS (9881) 与 SenseVoiceSmall STT (9882)',
            desc: '空闲零显存网关 + QQ 语音自动转写与回复',
            collapsible: true,
            defaultOpen: false,
            badge: ttsH.ok ? '9881 就绪' : '语音端点配置',
            extra: h(Button, { size: 'sm', onClick: load }, '探活')
          },
          h(
            Row,
            { label: '服务健康与今日剩余配额' },
            h(State, { tone: ttsH.ok ? 'ok' : 'warn', label: ttsH.ok ? '9881 TTS 就绪' : '9881 离线' }),
            h(State, { tone: sttH.ok ? 'ok' : 'warn', label: sttH.ok ? '9882 STT 就绪' : '9882 离线' }),
            h(Tag, null, 'TTS 剩余 ' + (valueOr(vInfo.ttsLeft, '—'))),
            h(Tag, null, 'STT 剩余 ' + (valueOr(vInfo.sttLeft, '—')))
          ),
          h(
            Row,
            { label: '启用语音总开关 / 回复语音策略' },
            h('span', { className: 'fc-row-help' }, '总开关'),
            h(Switch, {
              checked: voiceCfg.enabled,
              onChange: function (v) {
                setVoiceCfg(Object.assign({}, voiceCfg, { enabled: v }));
              }
            }),
            h(Seg, {
              value: voiceCfg.speak,
              options: [
                { value: 'never', label: '仅手动 never' },
                { value: 'mirror', label: '镜像回语音 mirror' },
                { value: 'sometimes', label: '自然偶发 sometimes' }
              ],
              onChange: function (v) {
                setVoiceCfg(Object.assign({}, voiceCfg, { speak: v }));
              }
            }),
            h(Input, {
              value: voiceCfg.ttsVoice,
              mono: true,
              width: '110px',
              placeholder: '音色(dayu)',
              onChange: function (v) {
                setVoiceCfg(Object.assign({}, voiceCfg, { ttsVoice: v }));
              }
            }),
            h(Input, {
              value: voiceCfg.maxChars,
              mono: true,
              width: '80px',
              placeholder: '字数上限',
              onChange: function (v) {
                setVoiceCfg(Object.assign({}, voiceCfg, { maxChars: v }));
              }
            })
          ),
          h(
            Row,
            { label: '网关地址与每日配额上限 (TTS / STT)' },
            h(Input, {
              value: voiceCfg.ttsBaseURL,
              mono: true,
              width: '190px',
              onChange: function (v) {
                setVoiceCfg(Object.assign({}, voiceCfg, { ttsBaseURL: v }));
              }
            }),
            h(Input, {
              value: voiceCfg.sttBaseURL,
              mono: true,
              width: '190px',
              onChange: function (v) {
                setVoiceCfg(Object.assign({}, voiceCfg, { sttBaseURL: v }));
              }
            }),
            h(Input, {
              value: voiceCfg.ttsPerDay,
              mono: true,
              width: '72px',
              onChange: function (v) {
                setVoiceCfg(Object.assign({}, voiceCfg, { ttsPerDay: v }));
              }
            }),
            h(Input, {
              value: voiceCfg.sttPerDay,
              mono: true,
              width: '72px',
              onChange: function (v) {
                setVoiceCfg(Object.assign({}, voiceCfg, { sttPerDay: v }));
              }
            }),
            h(
              Button,
              {
                tone: 'primary',
                size: 'sm',
                onClick: function () {
                  props.onSaveConfig(
                    {
                      media: {
                        voice: {
                          enabled: voiceCfg.enabled,
                          speak: voiceCfg.speak,
                          maxChars: Number(voiceCfg.maxChars) || 80,
                          ttsPerDay: Number(voiceCfg.ttsPerDay) || 60,
                          sttPerDay: Number(voiceCfg.sttPerDay) || 200,
                          ttsBaseURL: voiceCfg.ttsBaseURL,
                          sttBaseURL: voiceCfg.sttBaseURL,
                          ttsVoice: voiceCfg.ttsVoice,
                          ttsModel: voiceCfg.ttsModel,
                          sttModel: voiceCfg.sttModel
                        }
                      }
                    },
                    '语音配置已保存'
                  );
                }
              },
              '保存语音配置'
            )
          ),
          h(
            Row,
            { label: '当前激活语音模型 (TTS / STT)' },
            h(Input, {
              value: voiceCfg.ttsModel,
              mono: true,
              width: '190px',
              placeholder: 'TTS 模型 (qwen3-tts-0.6b)',
              onChange: function (v) {
                setVoiceCfg(Object.assign({}, voiceCfg, { ttsModel: v }));
              }
            }),
            h(Input, {
              value: voiceCfg.sttModel,
              mono: true,
              width: '190px',
              placeholder: 'STT 模型 (SenseVoiceSmall)',
              onChange: function (v) {
                setVoiceCfg(Object.assign({}, voiceCfg, { sttModel: v }));
              }
            })
          )
        ),
        h(
          Group,
          { title: 'TTS 语音合成测试', desc: '仅测音频字节合成，或填 QQ 通道（如 private:10001）直发试听' },
          h(
            Row,
            { stack: true, label: '试听文本与可选投递通道' },
            h(Input, { value: testText, onChange: setTestText }),
            h(
              'div',
              { className: 'fc-row-ctrl' },
              h(Input, {
                value: targetChan,
                mono: true,
                width: '210px',
                placeholder: '可选：private:QQ号（留空仅测合成）',
                onChange: setTargetChan
              }),
              h(
                Button,
                {
                  tone: 'primary',
                  size: 'sm',
                  onClick: function () {
                    api('/media/voice/speak', {
                      method: 'POST',
                      body: { text: testText, sendToQqChannelId: targetChan.trim() || undefined }
                    }).then(function (r) {
                      setTestOut(r);
                      props.toast(r && r.ok ? '合成成功 (' + fmtBytes(r.bytesLength) + ')' : (r && r.error) || '合成失败', r && r.ok ? 'ok' : 'err');
                    });
                  }
                },
                '合成测试'
              )
            ),
            testOut && h('pre', { className: 'fc-code' }, JSON.stringify(testOut, null, 2))
          )
        ),
        h(PresenceAudioSection, { config: props.config, onSaveConfig: props.onSaveConfig, toast: props.toast })
      );
    }

    function PresenceAudioSection(props) {
      var cfg = props.config || {};
      var presCfg = cfg.presence || {};
      var cfgVoice = (cfg.media && cfg.media.voice) || {};
      var formState = React.useState({
        smtcEnabled: presCfg.smtcEnabled === true,
        workflowEnabled: presCfg.workflowEnabled !== false,
        autoRecordMusic: presCfg.autoRecordMusic !== false,
        weatherEnabled: presCfg.weatherEnabled === true,
        weatherCity: presCfg.weatherCity || '',
        solarTermsEnabled: presCfg.solarTermsEnabled !== false,
        ttsEngine: cfgVoice.ttsEngine || 'auto',
        paralinguisticEnabled: cfgVoice.paralinguisticEnabled !== false
      });
      var form = formState[0];
      var setForm = formState[1];
      var stState = React.useState(null);
      var presStatus = stState[0];
      var setPresStatus = stState[1];
      var envState = React.useState(null);
      var envStatus = envState[0];
      var setEnvStatus = envState[1];
      var callState = React.useState(null);
      var callStat = callState[0];
      var setCallStat = callState[1];
      var sampleState = React.useState('<|zh|><|SAD|><|Sigh|>没事，挺好的');
      var sampleRaw = sampleState[0];
      var setSampleRaw = sampleState[1];
      var parsedState = React.useState(null);
      var parsedOut = parsedState[0];
      var setParsedOut = parsedState[1];

      React.useEffect(
        function () {
          setForm({
            smtcEnabled: presCfg.smtcEnabled === true,
            workflowEnabled: presCfg.workflowEnabled !== false,
            autoRecordMusic: presCfg.autoRecordMusic !== false,
            weatherEnabled: presCfg.weatherEnabled === true,
            weatherCity: presCfg.weatherCity || '',
            solarTermsEnabled: presCfg.solarTermsEnabled !== false,
            ttsEngine: cfgVoice.ttsEngine || 'auto',
            paralinguisticEnabled: cfgVoice.paralinguisticEnabled !== false
          });
        },
        [presCfg.smtcEnabled, presCfg.workflowEnabled, presCfg.autoRecordMusic, presCfg.weatherEnabled, presCfg.weatherCity, presCfg.solarTermsEnabled, cfgVoice.ttsEngine, cfgVoice.paralinguisticEnabled]
      );

      function loadPres() {
        api('/presence/status').then(function (r) {
          if (r && r.ok) setPresStatus(r);
        });
        api('/presence/environment').then(function (r) {
          if (r && r.ok) setEnvStatus(r);
        });
        api('/media/voice/call-status').then(function (r) {
          if (r && r.ok) setCallStat(r);
        });
      }
      React.useEffect(loadPres, []);

      return h(
        Group,
        {
          title: '共处感知 (SMTC 共听) 与副语言音频情感',
          desc: 'Windows 零截屏音乐标题共听 + DSH 工作流 + SenseVoice 情绪/叹气听觉与 CosyVoice 3/IndexTTS2（默认收起）',
          collapsible: true,
          defaultOpen: false,
          badge: presStatus && presStatus.media && presStatus.media.playing ? '正在共听' : (form.ttsEngine || 'auto'),
          extra: h(
            'div',
            { className: 'fc-row-ctrl' },
            h(
              Button,
              {
                size: 'sm',
                onClick: function () {
                  api('/presence/probe', { method: 'POST', body: {} }).then(function (r) {
                    if (r && r.status) setPresStatus(r.status);
                    props.toast(r && r.active ? ('探测到播放: ' + (r.media && r.media.displayTitle || '未知曲目')) : '当前无活跃播放器或非 Win32 宿主机');
                  });
                }
              },
              '一键探测媒体'
            ),
            h(
              Button,
              {
                size: 'sm',
                tone: 'primary',
                onClick: function () {
                  props.onSaveConfig(
                    {
                      presence: {
                        smtcEnabled: form.smtcEnabled,
                        workflowEnabled: form.workflowEnabled,
                        autoRecordMusic: form.autoRecordMusic,
                        weatherEnabled: form.weatherEnabled,
                        weatherCity: form.weatherCity,
                        solarTermsEnabled: form.solarTermsEnabled
                      },
                      media: {
                        voice: {
                          ttsEngine: form.ttsEngine,
                          paralinguisticEnabled: form.paralinguisticEnabled
                        }
                      }
                    },
                    '共处与副语言配置已保存'
                  );
                }
              },
              '保存配置'
            )
          )
        },
        h(
          Row,
          { label: '低侵入桌面共处感知开关' },
          h('span', { className: 'fc-row-help' }, 'SMTC 共听'),
          h(Switch, {
            checked: form.smtcEnabled,
            onChange: function (v) { setForm(Object.assign({}, form, { smtcEnabled: v })); }
          }),
          h('span', { className: 'fc-row-help' }, 'DSH 工作流感知'),
          h(Switch, {
            checked: form.workflowEnabled,
            onChange: function (v) { setForm(Object.assign({}, form, { workflowEnabled: v })); }
          }),
          h('span', { className: 'fc-row-help' }, '自动记入手账'),
          h(Switch, {
            checked: form.autoRecordMusic,
            onChange: function (v) { setForm(Object.assign({}, form, { autoRecordMusic: v })); }
          })
        ),
        h(
          Row,
          { label: '情感语音合成引擎与副语言听觉' },
          h(Seg, {
            value: form.ttsEngine,
            options: [
              { value: 'auto', label: '自动 auto' },
              { value: 'cosyvoice3', label: 'CosyVoice 3' },
              { value: 'indextts2', label: 'IndexTTS2' },
              { value: 'openai', label: '标准 OpenAI' }
            ],
            onChange: function (v) { setForm(Object.assign({}, form, { ttsEngine: v })); }
          }),
          h('span', { className: 'fc-row-help' }, '识别叹气/笑声与嘴硬'),
          h(Switch, {
            checked: form.paralinguisticEnabled,
            onChange: function (v) { setForm(Object.assign({}, form, { paralinguisticEnabled: v })); }
          })
        ),
        h(
          Row,
          { label: '物理天气与二十四节气感知（可选 Open-Meteo）' },
          h('span', { className: 'fc-row-help' }, '城市天气'),
          h(Switch, {
            checked: form.weatherEnabled,
            onChange: function (v) { setForm(Object.assign({}, form, { weatherEnabled: v })); }
          }),
          h(Select, {
            value: form.weatherCity,
            width: '130px',
            options: [
              { value: '', label: '选择城市…' },
              { value: '北京', label: '北京' },
              { value: '上海', label: '上海' },
              { value: '广州', label: '广州' },
              { value: '深圳', label: '深圳' },
              { value: '杭州', label: '杭州' },
              { value: '成都', label: '成都' },
              { value: '南京', label: '南京' },
              { value: '武汉', label: '武汉' },
              { value: '西安', label: '西安' },
              { value: '重庆', label: '重庆' },
              { value: '苏州', label: '苏州' },
              { value: '厦门', label: '厦门' },
              { value: '哈尔滨', label: '哈尔滨' }
            ],
            onChange: function (v) { setForm(Object.assign({}, form, { weatherCity: v })); }
          }),
          h('span', { className: 'fc-row-help' }, '节气提示'),
          h(Switch, {
            checked: form.solarTermsEnabled,
            onChange: function (v) { setForm(Object.assign({}, form, { solarTermsEnabled: v })); }
          }),
          h(
            Button,
            {
              size: 'sm',
              onClick: function () {
                api('/presence/environment/refresh', {
                  method: 'POST',
                  body: { city: form.weatherCity || '上海' }
                }).then(function (r) {
                  if (r && r.status) setEnvStatus(r.status);
                  props.toast(r && r.ok && r.weather ? ('已刷新天气: ' + r.weather.city + ' ' + r.weather.label + ' ' + r.weather.tempC + '°C') : ((r && r.reason) || '天气刷新失败'), r && r.ok ? 'ok' : 'err');
                });
              }
            },
            '刷新天气/节气'
          )
        ),
        h(
          Row,
          { label: '浏览器实时语音通话舱（自适应 VAD + 随时打断）' },
          h('a', { className: 'fc-btn', href: '/api/plugins/fish-core/overlay/voice-call', target: '_blank', rel: 'noreferrer' }, '打开实时语音通话舱 (/overlay/voice-call)'),
          callStat && h(Tag, { tone: callStat.enabled ? 'ok' : 'default' }, '累计通话 ' + (callStat.turnCount || 0) + ' 轮 · 打断 ' + (callStat.bargeInCount || 0) + ' 次')
        ),
        (presStatus || envStatus) &&
          h(
            Row,
            { label: '当前感知快照' },
            presStatus && h(Tag, null, '平台 ' + (presStatus.platform || 'unknown')),
            presStatus && h(Tag, { tone: presStatus.media && presStatus.media.playing ? 'ok' : 'default' }, presStatus.media && presStatus.media.displayTitle ? presStatus.media.displayTitle : '暂无共听曲目'),
            presStatus && presStatus.workflow && h(Tag, null, '专注 ' + (presStatus.workflow.streakMin || 0) + 'm · 错误 ' + (presStatus.workflow.recentErrorCount || 0)),
            envStatus && envStatus.solarTerm && h(Tag, { tone: 'accent' }, '节气 ' + envStatus.solarTerm.current + ' · ' + (envStatus.dayPhaseZh || envStatus.dayPhase || '')),
            envStatus && envStatus.weather && h(Tag, { tone: 'ok' }, envStatus.weather.city + ' ' + envStatus.weather.label + ' ' + envStatus.weather.tempC + '°C')
          ),
        h(
          Row,
          { stack: true, label: 'SenseVoice 副语言标签解析试测' },
          h(
            'div',
            { className: 'fc-row-ctrl' },
            h(Input, { value: sampleRaw, width: '280px', onChange: setSampleRaw }),
            h(
              Button,
              {
                size: 'sm',
                onClick: function () {
                  api('/media/paralinguistic/analyze', { method: 'POST', body: { rawText: sampleRaw } }).then(function (r) {
                    if (r && r.ok) setParsedOut(r);
                  });
                }
              },
              '解析标签'
            )
          ),
          parsedOut && h('pre', { className: 'fc-code' }, JSON.stringify({ cleanText: parsedOut.cleanText, emotion: parsedOut.emotionZh || parsedOut.emotion, events: parsedOut.eventsZh, hasMismatch: parsedOut.hasMismatch, mismatchHint: parsedOut.mismatchHint }, null, 2))
        )
      );
    }

    function trollDesc(v) {
      if (v <= 20) return '很低：保持尊重，黑称不接';
      if (v <= 45) return '偏低：损操作可以，不损人';
      if (v <= 70) return '中等：跟着群聊节奏玩梗';
      return '很高：放开串，自然接黑话';
    }

    function WhaleStickerPanel(props) {
      var stState = React.useState({
        stickers: [],
        totalMatched: 0,
        stats: { total: 0, taggedCount: 0, untaggedCount: 0, qqFaceLabelCount: 0 },
        qqFaces: [],
        config: { enabled: true, autoSend: true, autoSendProb: 0.38, groupAutoSendProb: 0.24, cooldownMinutes: 2 }
      });
      var data = stState[0];
      var setData = stState[1];
      var fState = React.useState('all');
      var filterMode = fState[0];
      var setFilterMode = fState[1];
      var qState = React.useState('');
      var query = qState[0];
      var setQuery = qState[1];
      var offState = React.useState(0);
      var offset = offState[0];
      var setOffset = offState[1];
      var edState = React.useState(null);
      var editing = edState[0];
      var setEditing = edState[1];
      var bState = React.useState(false);
      var busy = bState[0];
      var setBusy = bState[1];
      var clrState = React.useState('');
      var clearGid = clrState[0];
      var setClearGid = clrState[1];

      function loadStickers(nextQ, nextFilter, nextOff) {
        var qs =
          '/stickers?q=' +
          encodeURIComponent(nextQ || '') +
          '&filter=' +
          encodeURIComponent(nextFilter || 'all') +
          '&offset=' +
          String(nextOff || 0) +
          '&limit=24';
        api(qs).then(function (r) {
          if (r && r.ok) setData(r);
        });
      }

      React.useEffect(
        function () {
          loadStickers(query, filterMode, offset);
        },
        [query, filterMode, offset]
      );

      var cfg = data.config || {};
      var stats = data.stats || {};
      var items = data.stickers || [];

      function saveCfg(patch) {
        api('/stickers/config', { method: 'POST', body: patch }).then(function (r) {
          if (r && r.ok) {
            props.toast('表情包发送策略已保存');
            setData(Object.assign({}, data, { config: r.stickers || Object.assign({}, cfg, patch) }));
          } else {
            props.toast((r && r.error) || '保存失败', 'err');
          }
        });
      }

      return h(
        Group,
        {
          title: '鲸鱼娘表情包与标签库 (' + (stats.total || 0) + ' 张)',
          desc:
            '内置原创鲸鱼娘 Q 版表情包 + QQ 系统表情标签（' +
            (stats.qqFaceLabelCount || 0) +
            ' 条）+ 本地目录导入；支持按语境/情绪自动附带',
          collapsible: true,
          defaultOpen: false,
          badge: '已打标 ' + (stats.taggedCount || 0) + '/' + (stats.total || 0)
        },
        h(
          Row,
          { label: '表情包总览与发送频率调节' },
          h(Tag, { tone: 'accent' }, '总计 ' + (stats.total || 0) + ' 张'),
          h(Tag, { tone: 'ok' }, '已打标 ' + (stats.taggedCount || 0)),
          (stats.untaggedCount || 0) > 0 && h(Tag, { tone: 'warn' }, '缺标签 ' + stats.untaggedCount),
          h('span', { className: 'fc-row-help' }, '启用'),
          h(Switch, {
            checked: cfg.enabled !== false,
            onChange: function (v) {
              saveCfg({ enabled: v });
            }
          }),
          h('span', { className: 'fc-row-help' }, '自动附带'),
          h(Switch, {
            checked: cfg.autoSend !== false,
            onChange: function (v) {
              saveCfg({ autoSend: v });
            }
          }),
          h('span', { className: 'fc-row-help' }, '群聊 pHash 收图'),
          h(Switch, {
            checked: cfg.collectInbound !== false,
            onChange: function (v) {
              saveCfg({ collectInbound: v });
            }
          })
        ),
        h(
          Row,
          { label: '私聊 / 群聊概率与冷却控制', stack: true },
          h(
            'div',
            { className: 'fc-slider-grid' },
            h(
              'div',
              { className: 'fc-slider-card' },
              h('span', { className: 'fc-ctrl-tile-label' }, '私聊概率 ' + Math.round((cfg.autoSendProb != null ? cfg.autoSendProb : 0.38) * 100) + '%'),
              h('input', {
                type: 'range',
                min: 0,
                max: 80,
                step: 2,
                value: Math.round((cfg.autoSendProb != null ? cfg.autoSendProb : 0.38) * 100),
                className: 'fc-slider',
                onChange: function (e) {
                  var nextCfg = Object.assign({}, cfg, { autoSendProb: Number(e.target.value) / 100 });
                  setData(Object.assign({}, data, { config: nextCfg }));
                }
              })
            ),
            h(
              'div',
              { className: 'fc-slider-card' },
              h('span', { className: 'fc-ctrl-tile-label' }, '群聊概率 ' + Math.round((cfg.groupAutoSendProb != null ? cfg.groupAutoSendProb : 0.24) * 100) + '%'),
              h('input', {
                type: 'range',
                min: 0,
                max: 60,
                step: 2,
                value: Math.round((cfg.groupAutoSendProb != null ? cfg.groupAutoSendProb : 0.24) * 100),
                className: 'fc-slider',
                onChange: function (e) {
                  var nextCfg = Object.assign({}, cfg, { groupAutoSendProb: Number(e.target.value) / 100 });
                  setData(Object.assign({}, data, { config: nextCfg }));
                }
              })
            ),
            h(
              'div',
              { className: 'fc-slider-card' },
              h('span', { className: 'fc-ctrl-tile-label' }, '同频道冷却 ' + String(cfg.cooldownMinutes != null ? cfg.cooldownMinutes : 2) + ' 分钟'),
              h('input', {
                type: 'range',
                min: 0,
                max: 30,
                step: 1,
                value: cfg.cooldownMinutes != null ? cfg.cooldownMinutes : 2,
                className: 'fc-slider',
                onChange: function (e) {
                  var nextCfg = Object.assign({}, cfg, { cooldownMinutes: Number(e.target.value) });
                  setData(Object.assign({}, data, { config: nextCfg }));
                }
              })
            ),
            h(
              'div',
              { className: 'fc-slider-card' },
              h(
                Button,
                {
                  size: 'sm',
                  tone: 'primary',
                  onClick: function () {
                    saveCfg({
                      autoSendProb: cfg.autoSendProb,
                      groupAutoSendProb: cfg.groupAutoSendProb,
                      cooldownMinutes: cfg.cooldownMinutes
                    });
                  }
                },
                '保存表情包策略'
              ),
              h(
                Button,
                {
                  size: 'sm',
                  disabled: busy,
                  onClick: function () {
                    setBusy(true);
                    api('/stickers/import-fish-soul', { method: 'POST', body: {} }).then(function (r) {
                      setBusy(false);
                      if (r && r.ok) {
                        props.toast('导入完成：新增 ' + (r.added || 0) + ' 张，更新标签 ' + (r.updatedTags || 0) + ' 张');
                        loadStickers(query, filterMode, 0);
                      } else {
                        props.toast((r && r.error) || '导入失败', 'err');
                      }
                    });
                  }
                },
                '导入原 fish-soul 表情包'
              ),
              h(
                Button,
                {
                  size: 'sm',
                  disabled: busy,
                  onClick: function () {
                    setBusy(true);
                    api('/stickers/auto-tag', { method: 'POST', body: { limit: 16 } }).then(function (r) {
                      setBusy(false);
                      if (r && r.ok) {
                        props.toast('视觉补标完成：成功 ' + (r.tagged || 0) + ' 张');
                        loadStickers(query, filterMode, offset);
                      } else {
                        props.toast((r && r.error) || '视觉补标不可用', 'err');
                      }
                    });
                  }
                },
                'AI 补全无标签'
              ),
              h(Input, {
                value: clearGid,
                placeholder: '群号清理入站表情',
                width: '130px',
                onChange: setClearGid
              }),
              h(ConfirmButton, {
                label: '清群表情',
                confirmLabel: '确认清理该群收集图',
                disabled: busy || !String(clearGid || '').trim(),
                onConfirm: function () {
                  api('/stickers/clear-group', { method: 'POST', body: { groupId: String(clearGid || '').trim() } }).then(function (r) {
                    props.toast(r && r.ok ? '已清理群表情 ' + (r.removed || 0) + ' 张' : (r && r.error) || '清理失败', r && r.ok ? 'ok' : 'err');
                    setClearGid('');
                    loadStickers(query, filterMode, 0);
                  });
                }
              })
            )
          )
        ),
        h(
          Row,
          { stack: true },
          h(
            'div',
            { className: 'fc-toolbar' },
            h(
              'div',
              { className: 'fc-row-ctrl' },
              [
                { id: 'all', label: '全部' },
                { id: 'tagged', label: '已打标' },
                { id: 'untagged', label: '缺标签' },
                { id: 'bundled', label: '内置鲸鱼娘' },
                { id: 'custom', label: '本地导入' }
              ].map(function (f) {
                return h(
                  'button',
                  {
                    key: f.id,
                    type: 'button',
                    className: 'fc-filter-pill',
                    'data-active': filterMode === f.id ? 'true' : 'false',
                    onClick: function () {
                      setFilterMode(f.id);
                      setOffset(0);
                    }
                  },
                  f.label
                );
              })
            ),
            h(Input, {
              value: query,
              width: '210px',
              placeholder: '搜表情标题 / 标签 / 情绪 / QQ表情',
              onChange: function (v) {
                setQuery(v);
                setOffset(0);
              }
            })
          )
        ),
        editing &&
          h(
            'div',
            { className: 'fc-sticker-editor' },
            h(
              'div',
              { className: 'fc-toolbar' },
              h('strong', null, '编辑表情标签：' + (editing.title || editing.id) + ' (' + editing.id + ')'),
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () {
                    setEditing(null);
                  }
                },
                '收起'
              )
            ),
            h(
              'div',
              { className: 'fc-row-ctrl', style: { width: '100%' } },
              h(Input, {
                value: editing.title,
                width: '150px',
                placeholder: '标题',
                onChange: function (v) {
                  setEditing(Object.assign({}, editing, { title: v }));
                }
              }),
              h(Input, {
                value: editing.tagsStr,
                width: '260px',
                placeholder: '标签（逗号分隔，如：开心,贴贴）',
                onChange: function (v) {
                  setEditing(Object.assign({}, editing, { tagsStr: v }));
                }
              }),
              h(Input, {
                value: editing.emotionsStr,
                width: '180px',
                placeholder: '情绪（如：happy,warm）',
                onChange: function (v) {
                  setEditing(Object.assign({}, editing, { emotionsStr: v }));
                }
              }),
              h(Input, {
                value: editing.scenesStr,
                width: '180px',
                placeholder: '场景（如：casual,comfort）',
                onChange: function (v) {
                  setEditing(Object.assign({}, editing, { scenesStr: v }));
                }
              })
            ),
            h(
              'div',
              { className: 'fc-row-ctrl' },
              h('span', { className: 'fc-row-help' }, '启用'),
              h(Switch, {
                checked: editing.enabled !== false,
                onChange: function (v) {
                  setEditing(Object.assign({}, editing, { enabled: v }));
                }
              }),
              h('span', { className: 'fc-row-help' }, '低落安慰可用'),
              h(Switch, {
                checked: Boolean(editing.safeInDistress),
                onChange: function (v) {
                  setEditing(Object.assign({}, editing, { safeInDistress: v }));
                }
              }),
              h(
                Button,
                {
                  size: 'sm',
                  tone: 'primary',
                  onClick: function () {
                    api('/stickers/tags', {
                      method: 'POST',
                      body: {
                        id: editing.id,
                        title: editing.title,
                        tags: editing.tagsStr,
                        emotions: editing.emotionsStr,
                        scenes: editing.scenesStr,
                        enabled: editing.enabled,
                        safeInDistress: editing.safeInDistress
                      }
                    }).then(function (r) {
                      if (r && r.ok) {
                        props.toast('标签已保存');
                        setEditing(null);
                        loadStickers(query, filterMode, offset);
                      } else {
                        props.toast((r && r.error) || '保存失败', 'err');
                      }
                    });
                  }
                },
                '保存标签'
              )
            )
          ),
        h(
          'div',
          { className: 'fc-sticker-grid' },
          items.map(function (st) {
            var isSel = editing && editing.id === st.id;
            return h(
              'button',
              {
                key: st.id,
                type: 'button',
                className: 'fc-sticker-card',
                'data-selected': isSel ? 'true' : 'false',
                onClick: function () {
                  setEditing({
                    id: st.id,
                    title: st.title || st.id,
                    tagsStr: (st.tags || []).join(', '),
                    emotionsStr: (st.emotions || []).join(', '),
                    scenesStr: (st.scenes || []).join(', '),
                    enabled: st.enabled !== false,
                    safeInDistress: Boolean(st.safeInDistress)
                  });
                }
              },
              h(
                'div',
                { className: 'fc-sticker-thumb-wrap' },
                h('img', {
                  className: 'fc-sticker-thumb',
                  src: BASE + '/stickers/image/' + encodeURIComponent(st.id),
                  alt: st.title || st.id,
                  loading: 'lazy'
                })
              ),
              h('div', { className: 'fc-sticker-title' }, st.title || st.id),
              h(
                'div',
                { className: 'fc-sticker-tags' },
                (st.tags && st.tags.length > 0
                  ? st.tags.slice(0, 3).map(function (tg) {
                      return h('span', { key: tg, className: 'fc-sticker-chip' }, tg);
                    })
                  : [h('span', { key: 'none', className: 'fc-sticker-chip' }, '未打标')])
              )
            );
          })
        ),
        (data.totalMatched || 0) > 24 &&
          h(
            'div',
            { className: 'fc-load-more' },
            h(
              Button,
              {
                size: 'sm',
                disabled: offset === 0,
                onClick: function () {
                  setOffset(Math.max(0, offset - 24));
                }
              },
              '上一页'
            ),
            h('span', { className: 'fc-row-help' }, '第 ' + String(Math.floor(offset / 24) + 1) + ' 页 / 共 ' + String(data.totalMatched || 0) + ' 张'),
            h(
              Button,
              {
                size: 'sm',
                disabled: offset + 24 >= (data.totalMatched || 0),
                onClick: function () {
                  setOffset(offset + 24);
                }
              },
              '下一页'
            )
          )
      );
    }

    function MemeWikiTab(props) {
      var mState = React.useState({ total: 0, builtAt: '', enabled: true, autoInject: true, trollSwitch: true, trollLevel: 80 });
      var meta = mState[0];
      var setMeta = mState[1];
      var sState = React.useState(null);
      var syncState = sState[0];
      var setSyncState = sState[1];
      var qState = React.useState('');
      var query = qState[0];
      var setQuery = qState[1];
      var offState = React.useState(0);
      var offset = offState[0];
      var setOffset = offState[1];
      var resState = React.useState({ items: [], total: 0 });
      var searchRes = resState[0];
      var setSearchRes = resState[1];
      var emptyDraft = { title: '', oldTitle: '', aliases: '', tags: '', usage: '', origin: '', summary: '' };
      var draftState = React.useState(emptyDraft);
      var draft = draftState[0];
      var setDraft = draftState[1];

      function loadMeta() {
        api('/memewiki/state').then(function (r) {
          if (r && r.ok) {
            setMeta(r);
            if (r.sync) setSyncState(r.sync);
          }
        });
      }
      function loadList(nextQ, nextOff) {
        api('/memewiki/search?q=' + encodeURIComponent(nextQ) + '&limit=20&offset=' + String(nextOff || 0)).then(function (r) {
          if (r && r.ok) setSearchRes(r);
        });
      }
      React.useEffect(function () {
        loadMeta();
      }, []);
      React.useEffect(
        function () {
          loadList(query, offset);
        },
        [query, offset]
      );
      React.useEffect(
        function () {
          if (!syncState || syncState.status !== 'running') return;
          var stopped = false;
          var t = setTimeout(function () {
            api('/memewiki/sync').then(function (r) {
              if (stopped || !r || !r.ok) return;
              setSyncState(r);
              if (r.status === 'done' || r.status === 'error' || r.status === 'cancelled') {
                loadMeta();
                loadList(query, offset);
                props.onRefresh();
                if (r.status === 'done') {
                  props.toast('梗百科同步完成：新增 ' + (r.added || 0) + ' 条，更新 ' + (r.updated || 0) + ' 条');
                }
              }
            });
          }, 2000);
          return function () {
            stopped = true;
            clearTimeout(t);
          };
        },
        [syncState]
      );

      function saveMwCfg(patch) {
        var next = Object.assign({}, meta, patch);
        setMeta(next);
        api('/memewiki/config', { method: 'POST', body: patch }).then(function (r) {
          if (r && r.ok) {
            props.toast('梗百科策略已更新');
            props.onRefresh();
          }
        });
      }

      function startSync(mode) {
        api('/memewiki/sync', { method: 'POST', body: { mode: mode } }).then(function (r) {
          if (r && r.ok) {
            setSyncState(r.state || { status: 'running', output: [] });
            props.toast(mode === 'incremental' ? '已启动全量增量同步' : '已启动在线补新词条同步');
          } else {
            props.toast((r && r.error) || '无法启动同步', 'err');
          }
        });
      }

      var items = searchRes.items || [];
      var isSyncRunning = syncState && syncState.status === 'running';
      return h(
        React.Fragment,
        null,
        h(
          Group,
          {
            title: '集成梗百科词库 (' + (meta.total || 0) + ' 词条)',
            desc: '平时查询零外部联网；需同步最新网络梗时可手动从 cnmeme.wiki 增量拉取' + (meta.builtAt ? ' · 词库构建于 ' + meta.builtAt : ''),
            collapsible: true,
            defaultOpen: false,
            badge: (meta.total || 0) + ' 词条'
          },
          h(
            Row,
            { label: '对话注梗与怼人火力调控' },
            h('span', { className: 'fc-row-help' }, '总开关'),
            h(Switch, {
              checked: meta.enabled,
              onChange: function (v) {
                saveMwCfg({ enabled: v });
              }
            }),
            h('span', { className: 'fc-row-help' }, '自动注梗'),
            h(Switch, {
              checked: meta.autoInject,
              onChange: function (v) {
                saveMwCfg({ autoInject: v });
              }
            }),
            h('span', { className: 'fc-row-help' }, '允许反讽怼人'),
            h(Switch, {
              checked: meta.trollSwitch,
              onChange: function (v) {
                saveMwCfg({ trollSwitch: v });
              }
            })
          ),
          h(
            Row,
            {
              label: '怼人 / 玩梗浓度 (' + (valueOr(meta.trollLevel, 80)) + ' / 100)',
              help: trollDesc(valueOr(meta.trollLevel, 80))
            },
            h('input', {
              type: 'range',
              min: 0,
              max: 100,
              step: 5,
              value: valueOr(meta.trollLevel, 80),
              className: 'fc-slider',
              onChange: function (e) {
                setMeta(Object.assign({}, meta, { trollLevel: Number(e.target.value) }));
              }
            }),
            h(
              Button,
              {
                size: 'sm',
                tone: 'primary',
                onClick: function () {
                  saveMwCfg({ trollLevel: meta.trollLevel });
                }
              },
              '应用浓度'
            )
          ),
          h(
            Row,
            {
              label: '手动在线更新词库（cnmeme.wiki 公开 API）',
              help: '更新前会自动备份本地 memes.db；全站扫完约 3–5 分钟，过程中可继续聊天'
            },
            h(
              Button,
              {
                size: 'sm',
                tone: 'primary',
                disabled: Boolean(isSyncRunning),
                onClick: function () {
                  startSync('new_only');
                }
              },
              isSyncRunning ? '正在同步…' : '仅补新梗 (保留手改)'
            ),
            h(
              Button,
              {
                size: 'sm',
                disabled: Boolean(isSyncRunning),
                onClick: function () {
                  startSync('incremental');
                }
              },
              '全量增量更新'
            ),
            isSyncRunning &&
              h(
                Button,
                {
                  size: 'sm',
                  tone: 'danger',
                  onClick: function () {
                    api('/memewiki/sync/stop', { method: 'POST' }).then(function (r) {
                      if (r && r.state) setSyncState(r.state);
                      props.toast('已停止同步进程');
                    });
                  }
                },
                '停止同步'
              )
          ),
          syncState &&
            syncState.status !== 'idle' &&
            h(
              Row,
              {
                stack: true,
                label:
                  '同步状态：' +
                  syncState.status +
                  (syncState.total ? ' · 总词条 ' + syncState.total + ' (新增 ' + (syncState.added || 0) + ', 更新 ' + (syncState.updated || 0) + ')' : '')
              },
              syncState.error && h(Tag, { tone: 'err' }, syncState.error),
              syncState.output &&
                syncState.output.length > 0 &&
                h('pre', { className: 'fc-log-box' }, syncState.output.slice(-20).join('\n'))
            )
        ),
        h(
          Group,
          {
            title: draft.oldTitle ? '正在编辑词条：' + draft.oldTitle : '新增 / 编辑梗词条',
            desc: '对齐 dsh-memewiki 原字段（用法 / 来源出处 / 摘要 / 别名 / 标签），保存后下一轮对话立即生效',
            collapsible: true,
            defaultOpen: false,
            badge: '词条编辑器'
          },
          h(
            Row,
            { stack: true },
            h(
              'div',
              { className: 'fc-row-ctrl', style: { width: '100%' } },
              h(Input, {
                value: draft.title,
                width: '180px',
                placeholder: '梗词标题',
                onChange: function (v) {
                  setDraft(Object.assign({}, draft, { title: v }));
                }
              }),
              h(Input, {
                value: draft.aliases,
                width: '200px',
                placeholder: '别名（逗号分隔）',
                onChange: function (v) {
                  setDraft(Object.assign({}, draft, { aliases: v }));
                }
              }),
              h(Input, {
                value: draft.tags,
                width: '160px',
                placeholder: '分类标签',
                onChange: function (v) {
                  setDraft(Object.assign({}, draft, { tags: v }));
                }
              })
            ),
            h(Area, {
              rows: 3,
              value: draft.usage,
              placeholder: '怎么接 / 用法语境（注入系统提示的核心部分）…',
              onChange: function (v) {
                setDraft(Object.assign({}, draft, { usage: v }));
              }
            }),
            h(Area, {
              rows: 2,
              value: draft.origin,
              placeholder: '来源 / 出处（可选）…',
              onChange: function (v) {
                setDraft(Object.assign({}, draft, { origin: v }));
              }
            }),
            h(Input, {
              value: draft.summary,
              placeholder: '一句话摘要（可选）',
              onChange: function (v) {
                setDraft(Object.assign({}, draft, { summary: v }));
              }
            }),
            h(
              'div',
              { className: 'fc-row-ctrl' },
              h(
                Button,
                {
                  tone: 'primary',
                  size: 'sm',
                  onClick: function () {
                    if (!draft.title.trim()) {
                      props.toast('标题不能为空', 'err');
                      return;
                    }
                    api('/memewiki/save', { method: 'POST', body: draft }).then(function (r) {
                      if (r && r.ok) {
                        setDraft(emptyDraft);
                        props.toast('梗词条已保存：' + r.title);
                        loadMeta();
                        loadList(query, offset);
                      } else {
                        props.toast((r && r.error) || '保存失败', 'err');
                      }
                    });
                  }
                },
                '保存词条'
              ),
              draft.oldTitle &&
                h(
                  Button,
                  {
                    size: 'sm',
                    onClick: function () {
                      setDraft(emptyDraft);
                    }
                  },
                  '取消编辑'
                )
            )
          )
        ),
        h(
          Group,
          {
            title: '词库浏览与即时搜索',
            extra: h(
              'div',
              { className: 'fc-row-ctrl' },
              h(Input, {
                value: query,
                width: '220px',
                placeholder: '搜梗名、别名或摘要…',
                onChange: function (v) {
                  setOffset(0);
                  setQuery(v);
                }
              }),
              h(
                Button,
                {
                  size: 'sm',
                  disabled: offset <= 0,
                  onClick: function () {
                    setOffset(Math.max(0, offset - 20));
                  }
                },
                '上一页'
              ),
              h(
                Button,
                {
                  size: 'sm',
                  disabled: items.length < 20,
                  onClick: function () {
                    setOffset(offset + 20);
                  }
                },
                '下一页'
              )
            )
          },
          h(
            Row,
            { stack: true },
            items.length === 0
              ? h('div', { className: 'fc-empty' }, '无匹配词条')
              : h(
                  'div',
                  { className: 'fc-list' },
                  items.map(function (m) {
                    var previewText = m.usage || m.summary || m.origin || '';
                    return h(
                      'div',
                      { key: m.title, className: 'fc-item' },
                      h(
                        'div',
                        { className: 'fc-item-head' },
                        h(
                          'div',
                          { className: 'fc-row-ctrl' },
                          h('strong', null, h(HighlightText, { text: m.title, query: query })),
                          m.tags ? h(Tag, { tone: 'accent' }, m.tags) : null,
                          m.aliases ? h(Tag, null, '别名: ' + m.aliases) : null
                        ),
                        h(
                          'div',
                          { className: 'fc-row-ctrl' },
                          h(
                            Button,
                            {
                              size: 'sm',
                              onClick: function () {
                                api('/memewiki/get?title=' + encodeURIComponent(m.title)).then(function (d) {
                                  var row = (d && d.item) || m;
                                  setDraft({
                                    title: row.title || '',
                                    oldTitle: row.title || '',
                                    aliases: row.aliases || '',
                                    tags: row.tags || '',
                                    usage: row.usage || '',
                                    origin: row.origin || '',
                                    summary: row.summary || ''
                                  });
                                  props.toast('已拉取完整词条填入上方编辑框');
                                });
                              }
                            },
                            '编辑'
                          ),
                          h(ConfirmButton, {
                            label: '删除',
                            onConfirm: function () {
                              api('/memewiki/delete', { method: 'POST', body: { title: m.title } }).then(function () {
                                props.toast('已删除词条');
                                loadMeta();
                                loadList(query, offset);
                              });
                            }
                          })
                        )
                      ),
                      h('div', { className: 'fc-row-help' }, h(HighlightText, { text: previewText, query: query }))
                    );
                  })
                )
          ),
          h(WhaleStickerPanel, { toast: props.toast })
        )
      );
    }

    function SystemEngineTab(props) {
      var cfgEmb = (props.config && props.config.embedding) || {};
      var cfgSide = (props.config && props.config.sidecars) || {};
      var eState = React.useState({
        enabled: cfgEmb.enabled !== false,
        mode: cfgEmb.mode || 'auto',
        baseURL: cfgEmb.baseURL || 'http://127.0.0.1:18082/v1',
        apiKey: cfgEmb.apiKey || '',
        model: cfgEmb.model || 'Qwen3-Embedding-0.6B-Q8_0.gguf',
        preset: cfgEmb.preset || 'qwen3'
      });
      var embForm = eState[0];
      var setEmbForm = eState[1];
      var sidePathState = React.useState({
        llamaServerBin: cfgSide.llamaServerBin || '',
        embedModelPath: cfgSide.embedModelPath || ''
      });
      var sidePaths = sidePathState[0];
      var setSidePaths = sidePathState[1];
      React.useEffect(
        function () {
          setEmbForm({
            enabled: cfgEmb.enabled !== false,
            mode: cfgEmb.mode || 'auto',
            baseURL: cfgEmb.baseURL || 'http://127.0.0.1:18082/v1',
            apiKey: cfgEmb.apiKey || '',
            model: cfgEmb.model || 'Qwen3-Embedding-0.6B-Q8_0.gguf',
            preset: cfgEmb.preset || 'qwen3'
          });
        },
        [cfgEmb.enabled, cfgEmb.mode, cfgEmb.baseURL, cfgEmb.apiKey, cfgEmb.model, cfgEmb.preset]
      );
      React.useEffect(
        function () {
          setSidePaths({
            llamaServerBin: cfgSide.llamaServerBin || '',
            embedModelPath: cfgSide.embedModelPath || ''
          });
        },
        [cfgSide.llamaServerBin, cfgSide.embedModelPath]
      );

      var patchState = React.useState(null);
      var patchReport = patchState[0];
      var setPatchReport = patchState[1];
      var capState = React.useState(null);
      var caps = capState[0];
      var setCaps = capState[1];
      var sideState = React.useState(null);
      var sidecars = sideState[0];
      var setSidecars = sideState[1];
      var rrTestState = React.useState(null);
      var rrTest = rrTestState[0];
      var setRrTest = rrTestState[1];
      var rrBusyState = React.useState(false);
      var rrBusy = rrBusyState[0];
      var setRrBusy = rrBusyState[1];
      var upgState = React.useState(null);
      var upgResult = upgState[0];
      var setUpgResult = upgState[1];
      var upgBusyState = React.useState(false);
      var upgBusy = upgBusyState[0];
      var setUpgBusy = upgBusyState[1];
      var alertsState = React.useState({ conservativeMode: false, alerts: [] });
      var alertsInfo = alertsState[0];
      var setAlertsInfo = alertsState[1];
      var insightsState = React.useState([]);
      var insightsList = insightsState[0];
      var setInsightsList = insightsState[1];
      var rawState = React.useState(null);
      var rawCheck = rawState[0];
      var setRawCheck = rawState[1];

      function loadAll() {
        api('/sidecars/patches/check').then(function (r) {
          if (r && r.ok) setPatchReport(r);
        });
        api('/qq/capabilities').then(function (r) {
          if (r && r.ok) setCaps(r);
        });
        api('/sidecars/status').then(function (r) {
          if (r && r.ok) setSidecars(r);
        });
        api('/alerts?limit=20').then(function (r) {
          if (r && r.ok) setAlertsInfo({ conservativeMode: Boolean(r.conservativeMode), alerts: r.alerts || [] });
        });
        api('/insights?limit=12').then(function (r) {
          if (r && r.ok && Array.isArray(r.insights)) setInsightsList(r.insights);
        });
      }
      React.useEffect(loadAll, []);

      var plat = (sidecars && sidecars.platform) || (props.status && props.status.platform) || {};
      var embSrv = (sidecars && sidecars.embedServer) || {};
      var embSt = (props.status && props.status.embedding) || {};
      var rrSt = (props.status && props.status.reranker) || {};
      var lastProbe = embSt.lastProbe || {};
      var cov = embSt.coverage || {};

      function applyVectorModePreset(nextMode) {
        if (nextMode === 'disabled') {
          setEmbForm(Object.assign({}, embForm, { enabled: false, mode: 'disabled' }));
        } else if (nextMode === 'ollama') {
          setEmbForm(Object.assign({}, embForm, {
            enabled: true,
            mode: 'ollama',
            baseURL: 'http://127.0.0.1:11434/v1',
            model: 'bge-m3',
            preset: 'bge-m3',
            apiKey: ''
          }));
        } else if (nextMode === 'remote_api') {
          setEmbForm(Object.assign({}, embForm, {
            enabled: true,
            mode: 'remote_api',
            baseURL: embForm.baseURL && embForm.baseURL.indexOf('127.0.0.1') < 0 ? embForm.baseURL : 'https://api.siliconflow.cn/v1',
            model: embForm.model && embForm.model.indexOf('.gguf') < 0 ? embForm.model : 'BAAI/bge-m3',
            preset: 'bge-m3'
          }));
        } else {
          setEmbForm(Object.assign({}, embForm, {
            enabled: true,
            mode: 'local_llama',
            baseURL: 'http://127.0.0.1:18082/v1',
            model: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
            preset: 'qwen3',
            apiKey: ''
          }));
        }
      }

      return h(
        React.Fragment,
        null,
        h(
          Group,
          {
            title: '跨平台运行环境（Win / Linux / macOS / Android DSH-GO）',
            desc: '零 npm 依赖原生运行；移动端（DSH-GO）与无 GPU 设备默认可零配置纯 BM25 + 四图边运行，向量模型完全可选',
            extra: plat.label ? h(Tag, { tone: 'accent' }, plat.label + ' · ' + (plat.arch || '') + ' · ' + (plat.nodeVersion || '')) : null
          },
          plat.capabilities &&
            h(
              Row,
              { stack: true, label: '当前端能力矩阵' },
              h(
                'div',
                { className: 'fc-row-ctrl' },
                h(Tag, { tone: 'ok' }, '纯 BM25 + 四图边：全平台就绪'),
                h(Tag, { tone: 'ok' }, '远程 Embedding API：支持'),
                h(Tag, { tone: 'ok' }, '自有四协议 QQ 引擎：支持'),
                h(Tag, { tone: plat.capabilities.localLlamaServer ? 'ok' : 'warn' }, plat.capabilities.localLlamaServer ? '本地 llama-server 向量：支持' : '本地 llama-server：移动端建议改用远程或纯BM25')
              ),
              Array.isArray(plat.tips) &&
                plat.tips.map(function (tp, tidx) {
                  return h('div', { key: 'ptip-' + tidx, className: 'fc-row-help' }, '· ' + tp);
                })
            )
        ),
        h(
          Group,
          {
            title: '向量检索（可选安装 · 支持纯 BM25 / llama-server / Ollama / 远程 API）',
            desc: '未安装本地向量时插件自动 Fail-Open 退回 BM25 + Cue + 实体 + 四图边，聊天与记忆不受影响',
            collapsible: true,
            defaultOpen: false,
            badge: rrSt.onnxReady && rrSt.vocabReady ? 'Kurolace INT8 就绪' : '向量与精排配置',
            extra: h(
              'div',
              { className: 'fc-row-ctrl' },
              (!plat.id || plat.id !== 'android') &&
                h(
                  Button,
                  {
                    size: 'sm',
                    tone: 'primary',
                    onClick: function () {
                      props.toast('正在拉起 18082 并探活…');
                      api('/embedding/probe', { method: 'POST', body: { autoStart: true } }).then(function (r) {
                        props.toast(
                          r && r.ok
                            ? '18082 向量服务已在线 (' + (r.dim || '') + '维)'
                            : (r && (r.detail || (r.ensured && r.ensured.error) || r.error)) || '未安装可选本地向量服务，继续由纯 BM25 兜底',
                          r && r.ok ? 'ok' : 'warn'
                        );
                        loadAll();
                        props.onRefresh();
                      });
                    }
                  },
                  '启动本地并探活'
                ),
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () {
                    api('/embedding/probe', { method: 'POST' }).then(function (r) {
                      props.toast(
                        r && r.ok ? '向量服务探活成功 (' + (r.dim || '') + '维)' : (r && (r.detail || r.error)) || '探活离线（可选组件）',
                        r && r.ok ? 'ok' : 'warn'
                      );
                      loadAll();
                      props.onRefresh();
                    });
                  }
                },
                '立即探活'
              ),
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () {
                    api('/embedding/backfill', { method: 'POST', body: { limit: 64 } }).then(function (r) {
                      var n = (r && r.batch && r.batch.processed) || 0;
                      props.toast(r && r.ok ? '无损补齐向量 ' + n + ' 条' : (r && r.error) || '补齐失败', r && r.ok ? 'ok' : 'warn');
                      props.onRefresh();
                    });
                  }
                },
                '补齐缺失向量'
              ),
              h(ConfirmButton, {
                label: '重建全库向量索引',
                confirmLabel: '确认重算全部记忆向量',
                onConfirm: function () {
                  api('/embedding/rebuild', { method: 'POST' }).then(function (r) {
                    props.toast(r && r.ok ? '已触发增量重建 (gen ' + r.generationId + ')' : '重建失败', r && r.ok ? 'ok' : 'err');
                    props.onRefresh();
                  });
                }
              })
            )
          },
          h(
            Row,
            {
              stack: true,
              label: '快速选择向量运行方式（可一键切换为免安装模式）'
            },
            h(
              'div',
              { className: 'fc-mode-grid' },
              [
                { id: 'disabled', title: '纯 BM25 轻量模式', sub: '0 额外依赖 · Win/Linux/Mac/安卓全端通用' },
                { id: 'local_llama', title: '本地 llama-server (18082)', sub: '可选 GGUF（Qwen3-0.6B / BGE-M3）' },
                { id: 'ollama', title: '本地 Ollama (/v1)', sub: 'ollama pull bge-m3 后即可接入' },
                { id: 'remote_api', title: '远程 OpenAI 兼容 API', sub: '手机端 DSH-GO / 轻薄本推荐接入云端或电脑' }
              ].map(function (opt) {
                var actMode = !embForm.enabled ? 'disabled' : (embForm.mode || 'auto');
                var isMatch = actMode === opt.id || (opt.id === 'local_llama' && actMode === 'auto' && embForm.enabled);
                return h(
                  'button',
                  {
                    key: opt.id,
                    type: 'button',
                    className: 'fc-template-card',
                    'data-active': isMatch ? 'true' : 'false',
                    onClick: function () { applyVectorModePreset(opt.id); }
                  },
                  h('span', { className: 'fc-template-title' }, opt.title),
                  h('span', { className: 'fc-template-desc' }, opt.sub)
                );
              })
            )
          ),
          h(
            Row,
            {
              label: '服务探测、覆盖率与可选组件状态',
              help: lastProbe.detail || embSrv.lastError || '提示：可通过 CLI 运行 node scripts/install-embedding.mjs --check 查看或下载可选模型'
            },
            h(State, {
              tone: !embForm.enabled ? 'accent' : (lastProbe.ok ? 'ok' : 'warn'),
              label: !embForm.enabled ? '纯 BM25 模式（已关闭向量）' : (lastProbe.ok ? '向量在线 (' + (lastProbe.dim || 1024) + '维)' : (lastProbe.error || '可选服务未启动'))
            }),
            h(Tag, { tone: 'accent' }, '已向量化 ' + (valueOr(cov.vecIndexed, 0)) + ' / ' + (valueOr(cov.activeAtoms, 0))),
            h(Tag, { tone: embSrv.binaryExists ? 'ok' : 'default' }, embSrv.binaryExists ? 'llama-server 就绪' : 'llama-server 未安装(可选)'),
            h(Tag, { tone: embSrv.modelExists ? 'ok' : 'default' }, embSrv.modelExists ? 'GGUF 模型就绪' : 'GGUF 模型未安装(可选)'),
            embSrv.pid ? h(Tag, { tone: 'accent' }, 'PID ' + embSrv.pid) : null
          ),
          h(
            Row,
            { label: '开机自动拉起本地向量服务 (18082)' },
            h('span', { className: 'fc-row-help' }, '自动拉起本地 llama-server'),
            h(Switch, {
              checked: Boolean(cfgSide.embedAutoStart),
              onChange: function (v) {
                props.onSaveConfig({ sidecars: { embedAutoStart: v } }, v ? '已开启随插件自动拉起本地向量' : '已关闭本地向量自动拉起');
              }
            })
          ),
          h(
            Row,
            { label: '启用向量与模板预设 (preset)' },
            h(Switch, {
              checked: embForm.enabled,
              onChange: function (v) {
                setEmbForm(Object.assign({}, embForm, { enabled: v, mode: v ? (embForm.mode === 'disabled' ? 'auto' : embForm.mode) : 'disabled' }));
              }
            }),
            h(Seg, {
              value: embForm.preset,
              options: [
                { value: 'qwen3', label: 'Qwen3-Embedding' },
                { value: 'bge-m3', label: 'BGE-M3' },
                { value: 'raw', label: 'Raw' }
              ],
              onChange: function (v) {
                setEmbForm(Object.assign({}, embForm, { preset: v }));
              }
            })
          ),
          h(
            Row,
            { stack: true, label: '端点地址 (baseURL) / 模型名 (model) / 可选 API Key 与自定义本地路径' },
            h(
              'div',
              { className: 'fc-row-ctrl', style: { width: '100%' } },
              h(Input, {
                value: embForm.baseURL,
                mono: true,
                width: '220px',
                placeholder: 'http://127.0.0.1:18082/v1',
                onChange: function (v) { setEmbForm(Object.assign({}, embForm, { baseURL: v })); }
              }),
              h(Input, {
                value: embForm.model,
                mono: true,
                width: '215px',
                placeholder: 'Qwen3-Embedding-0.6B-Q8_0.gguf',
                onChange: function (v) { setEmbForm(Object.assign({}, embForm, { model: v })); }
              }),
              h(Input, {
                type: 'password',
                value: embForm.apiKey,
                mono: true,
                width: '165px',
                placeholder: 'API Key（本地留空）',
                onChange: function (v) { setEmbForm(Object.assign({}, embForm, { apiKey: v })); }
              }),
              h(
                Button,
                {
                  tone: 'primary',
                  size: 'sm',
                  onClick: function () {
                    props.onSaveConfig(
                      { embedding: embForm, sidecars: sidePaths },
                      '向量与跨端路径配置已保存'
                    );
                  }
                },
                '保存配置'
              )
            ),
            h(
              'div',
              { className: 'fc-row-ctrl', style: { width: '100%' } },
              h(Input, {
                value: sidePaths.llamaServerBin,
                mono: true,
                width: '285px',
                placeholder: '可选：自定义 llama-server 路径（留空自动查找）',
                onChange: function (v) { setSidePaths(Object.assign({}, sidePaths, { llamaServerBin: v })); }
              }),
              h(Input, {
                value: sidePaths.embedModelPath,
                mono: true,
                width: '285px',
                placeholder: '可选：自定义 GGUF 模型路径（留空自动查找）',
                onChange: function (v) { setSidePaths(Object.assign({}, sidePaths, { embedModelPath: v })); }
              })
            )
          ),
          embSrv.stderrTail &&
            embSrv.stderrTail.length > 0 &&
            h(
              Row,
              { stack: true, label: '最近 llama-server 日志' },
              h('pre', { className: 'fc-log-box' }, embSrv.stderrTail.join('\n'))
            ),
          h(
            Row,
            {
              label: 'Kurolace INT8 ONNX 本地交叉精排 + FP-Gate',
              help: rrTest
                ? ('最近测试：backend=' + (rrTest.backend || '-') + ' · latency=' + (rrTest.latencyMs || '-') + 'ms · maxLogit=' + (rrTest.maxLogit !== null ? rrTest.maxLogit : '-') + ' · gate=' + (rrTest.gate || 'pass'))
                : ('模型目录：' + (rrSt.modelDir || '默认 .dsh/fish-core/models/kurolace-reranker-tiny-zh-v1'))
            },
            h(State, {
              tone: rrSt.onnxReady && rrSt.vocabReady ? 'ok' : 'warn',
              label: rrSt.onnxReady && rrSt.vocabReady ? 'ONNX 权重与词表就绪' : '未就绪（可运行 setup:kurolace）'
            }),
            h(Tag, { tone: 'accent' }, '最近后端：' + ((rrSt.lastStatus && rrSt.lastStatus.backend) || rrSt.backend || 'auto')),
            h(
              Button,
              {
                size: 'sm',
                disabled: rrBusy,
                onClick: function () {
                  setRrBusy(true);
                  api('/reranker/test', { method: 'POST', body: {} }).then(function (r) {
                    setRrBusy(false);
                    setRrTest(r || null);
                    props.toast(
                      r && r.ok
                        ? ('Kurolace 精排实测成功：' + (r.backend || 'onnx') + ' (' + (r.latencyMs || '-') + 'ms)')
                        : ((r && (r.reason || r.error)) || '精排实测降级'),
                      r && r.ok && r.backend === 'onnx' ? 'ok' : 'warn'
                    );
                    props.onRefresh();
                  });
                }
              },
              rrBusy ? '推理中…' : '实机测试 Kurolace 精排'
            )
          )
        ),
        h(
          Group,
          {
            title: '边车守护与可选独立补丁（自有连接引擎）',
            collapsible: true,
            defaultOpen: false,
            badge: '18082 与补丁目录',
            extra: h(
              'div',
              { className: 'fc-row-ctrl' },
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () {
                    api('/sidecars/patches/check').then(function (r) {
                      setPatchReport(r || null);
                      props.toast(r && r.allPatched ? '8/8 可选补丁校验通过' : '已列出 8 项可选独立补丁', r && r.allPatched ? 'ok' : 'accent');
                      loadAll();
                    });
                  }
                },
                '检查独立补丁清单'
              ),
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () {
                    api('/sidecars/start', { method: 'POST', body: { target: 'embed' } }).then(function () {
                      props.toast('已发出启动本地向量服务指令');
                      loadAll();
                    });
                  }
                },
                '拉起向量服务'
              ),
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () {
                    api('/sidecars/stop', { method: 'POST', body: { target: 'embed' } }).then(function () {
                      props.toast('已停止由插件拉起的边车');
                      loadAll();
                    });
                  }
                },
                '停止边车'
              )
            )
          },
          patchReport &&
            h(
              Row,
              { stack: true, label: '可选独立补丁集 (不绑定内嵌进程)' },
              h(
                StepCapsule,
                { title: '展开查看 8 项独立补丁与边车状态', badge: (patchReport.patchCount || 8) + ' 补丁' },
                h('pre', { className: 'fc-code' }, JSON.stringify({ patches: patchReport, sidecars: sidecars }, null, 2))
              )
            ),
          caps &&
            h(
              Row,
              { stack: true, label: 'QQ ' + (caps.targetQqVersion || '9.9.19') + ' 全能力动作目录 (' + (caps.totalActions || 0) + ' 项)' },
              h(
                StepCapsule,
                { title: '展开查看全部 OneBot / QQ 能力域', badge: (caps.domainCount || 0) + ' 个域' },
                h('pre', { className: 'fc-code' }, JSON.stringify(caps, null, 2))
              )
            )
        ),
        h(
          Group,
          {
            title: '存量数据全量升级与回填（v0.2 架构一键对齐）',
            desc: '安全幂等升级所有历史人物关系、DualMem 印象摘要、PASB 写门控、SQ8 句向量、时间骨架、分人口癖与 13 项健康灯',
            collapsible: true,
            defaultOpen: false,
            badge: '全量回填引擎',
            extra: h(
              'div',
              { className: 'fc-row-ctrl' },
              h(
                Button,
                {
                  size: 'sm',
                  disabled: upgBusy,
                  onClick: function () {
                    setUpgBusy(true);
                    api('/system/upgrade-legacy', { method: 'POST', body: { dryRun: true } })
                      .then(function (r) {
                        if (r && r.ok) {
                          setUpgResult(r);
                          props.toast('已完成存量预览扫描');
                        } else {
                          props.toast((r && r.error) || '扫描失败', 'err');
                        }
                      })
                      .finally(function () { setUpgBusy(false); });
                  }
                },
                upgBusy ? '扫描中…' : '预览扫描'
              ),
              h(
                Button,
                {
                  size: 'sm',
                  tone: 'primary',
                  disabled: upgBusy,
                  onClick: function () {
                    setUpgBusy(true);
                    api('/system/upgrade-legacy', { method: 'POST', body: { dryRun: false } })
                      .then(function (r) {
                        if (r && r.ok) {
                          setUpgResult(r);
                          props.toast('已完成全量历史数据升级');
                          props.onRefresh();
                        } else {
                          props.toast((r && r.error) || '升级失败', 'err');
                        }
                      })
                      .finally(function () { setUpgBusy(false); });
                  }
                },
                upgBusy ? '执行中…' : '一键全量升级'
              )
            )
          },
          upgResult
            ? h(Row, { stack: true, label: upgResult.dryRun ? '升级预览扫描结果' : '升级执行对比报告' }, h('pre', { className: 'fc-code' }, JSON.stringify(upgResult, null, 2)))
            : h('div', { className: 'fc-empty' }, '点击右上角「预览扫描」或「一键全量升级」将旧库全量补齐到最新结构')
        ),
        h(
          Group,
          {
            title: '健康告警日志、可反驳洞察与 raw_logs 灾备重建',
            desc: '查看 N37–N46 红黄灯告警与 3 日保守降级状态、下线误总结洞察，或从每日 JSONL 原始日志重建 event_ledger',
            collapsible: true,
            defaultOpen: false,
            badge: (alertsInfo.alerts || []).length + ' 告警 / ' + insightsList.length + ' 洞察',
            extra: h(
              'div',
              { className: 'fc-row-ctrl' },
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () {
                    api('/insights/distill', { method: 'POST', body: { ownerId: 'user:master', scope: 'private' } }).then(function (r) {
                      if (r && r.ok) {
                        props.toast('已完成洞察提炼：' + (r.distilledCount || 0) + ' 条');
                        loadAll();
                      } else {
                        props.toast((r && r.error) || '提炼失败', 'err');
                      }
                    });
                  }
                },
                '提炼洞察'
              ),
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () {
                    api('/memory/rebuild-raw', { method: 'POST', body: { dryRun: true } }).then(function (r) {
                      if (r && r.ok) {
                        setRawCheck(r);
                        props.toast('已完成 raw_logs 完整性核验');
                      } else {
                        props.toast((r && r.error) || '核验失败', 'err');
                      }
                    });
                  }
                },
                '核验 raw_logs'
              ),
              h(ConfirmButton, {
                label: '灾备重建账本',
                confirmLabel: '确认从 raw_logs 回补',
                onConfirm: function () {
                  api('/memory/rebuild-raw', { method: 'POST', body: { dryRun: false } }).then(function (r) {
                    if (r && r.ok) {
                      setRawCheck(r);
                      props.toast('已回补 ' + (r.inserted || 0) + ' 条对话记录');
                    } else {
                      props.toast((r && r.error) || '重建失败', 'err');
                    }
                  });
                }
              })
            )
          },
          h(
            Row,
            { label: '降级与告警状态 (' + (alertsInfo.alerts || []).length + ' 条)' },
            h(Tag, { tone: alertsInfo.conservativeMode ? 'err' : 'ok' }, alertsInfo.conservativeMode ? '3日红灯保守模式已激活' : '运行模式正常'),
            (alertsInfo.alerts || []).length > 0 &&
              h(
                Button,
                {
                  size: 'sm',
                  onClick: function () {
                    api('/alerts/resolve', { method: 'POST', body: {} }).then(function (r) {
                      if (r && r.ok) {
                        props.toast('已标记全部告警处理完毕');
                        loadAll();
                      }
                    });
                  }
                },
                '全部标为已解决'
              )
          ),
          (alertsInfo.alerts || []).length > 0 &&
            h(
              'div',
              { className: 'fc-list' },
              alertsInfo.alerts.slice(0, 6).map(function (al) {
                return h(
                  'div',
                  { key: al.id, className: 'fc-item' },
                  h(
                    'div',
                    { className: 'fc-item-head' },
                    h('strong', null, '[' + al.metric_key + '] ' + (al.message || '')),
                    h(Tag, { tone: al.level === 'red' ? 'err' : 'warn' }, al.date_key + ' · ' + al.level)
                  )
                );
              })
            ),
          insightsList.length > 0 &&
            h(
              'div',
              { className: 'fc-list' },
              insightsList.slice(0, 6).map(function (ins) {
                return h(
                  'div',
                  { key: ins.id, className: 'fc-item' },
                  h(
                    'div',
                    { className: 'fc-item-head' },
                    h('span', null, ins.summary || ''),
                    h(ConfirmButton, {
                      label: '反驳下线',
                      confirmLabel: '确认标为 refuted',
                      onConfirm: function () {
                        api('/insights/refute', { method: 'POST', body: { id: ins.id } }).then(function (r) {
                          if (r && r.ok) {
                            props.toast('已下线该条洞察');
                            loadAll();
                          }
                        });
                      }
                    })
                  )
                );
              })
            ),
          rawCheck &&
            h(Row, { stack: true, label: 'raw_logs 核验 / 重建结果' }, h('pre', { className: 'fc-code' }, JSON.stringify(rawCheck, null, 2)))
        ),
        h(SoulBusDrawer, { toast: props.toast }),
        h(Ccv3CodecDrawer, { toast: props.toast, onReload: props.onReload }),
        h(CognitiveCoreDrawer, { toast: props.toast }),
        h(SoulCapsuleDrawer, { toast: props.toast, onReload: props.onReload })
      );
    }

    function SoulBusDrawer(props) {
      var busState = React.useState(null);
      var bus = busState[0];
      var setBus = busState[1];
      var vtsState = React.useState(null);
      var vts = vtsState[0];
      var setVts = vtsState[1];
      var adapterState = React.useState(null);
      var adapterOut = adapterState[0];
      var setAdapterOut = adapterState[1];

      function loadBus() {
        api('/events/latest?limit=6').then(function (r) {
          if (r && r.ok) setBus(r);
        });
        api('/embodiment/vts/status').then(function (r) {
          if (r && r.ok) setVts(r);
        });
        api('/embodiment/adapters/status').then(function (r) {
          if (r && r.ok) setAdapterOut(function (prev) { return Object.assign({}, prev || {}, { status: r }); });
        });
      }
      React.useEffect(loadBus, []);

      var snap = (bus && bus.snapshot) || {};
      return h(
        Group,
        {
          title: '灵魂事件总线（Live2D / 桌宠 SSE 桥接）',
          desc: '标准化 /events/stream 实时状态广播、鲸鱼娘桌面/OBS 挂件与 VTube Studio WebSocket 桥（默认收起）',
          collapsible: true,
          defaultOpen: false,
          badge: (snap.phase || 'idle') + ' · 订阅 ' + ((bus && bus.subscribers) || 0),
          extra: h(
            'div',
            { className: 'fc-row-ctrl' },
            h(Button, { size: 'sm', onClick: loadBus }, '刷新快照'),
            h(
              Button,
              {
                size: 'sm',
                tone: 'primary',
                onClick: function () {
                  api('/events/emit', {
                    method: 'POST',
                    body: { type: 'reply', payload: { phase: 'speaking', emotion: 'warm', moodPct: 72, text: '小鱼摆了摆尾巴～' } }
                  }).then(function (r) {
                    if (r && r.ok) {
                      props.toast('已广播测试气泡事件');
                      loadBus();
                    }
                  });
                }
              },
              '测试广播气泡'
            )
          )
        },
        h(
          Row,
          { label: 'SSE 订阅与自包含实时挂件' },
          h(Tag, { tone: 'accent' }, '/api/plugins/fish-core/events/stream'),
          h('a', { className: 'fc-btn', href: '/api/plugins/fish-core/overlay/pet', target: '_blank', rel: 'noreferrer' }, '打开鲸鱼娘实时挂件'),
          h('a', { className: 'fc-btn', href: '/api/plugins/fish-core/overlay/pet?transparent=1', target: '_blank', rel: 'noreferrer' }, '透明底 OBS 源')
        ),
        h(
          Row,
          { label: 'VTube Studio WebSocket 桥 (8001)' },
          h(Tag, { tone: vts && vts.authenticated ? 'ok' : 'default' }, vts && vts.authenticated ? 'VTS 已鉴权' : (vts && vts.connected ? '已连待授权' : '未连接')),
          h(
            Button,
            {
              size: 'sm',
              onClick: function () {
                api('/embodiment/vts/connect', { method: 'POST', body: {} }).then(function (r) {
                  if (r && r.status) setVts(r.status);
                  props.toast((r && r.ok) ? '已发起 VTS 连接请求' : ((r && r.error) || '连接失败'), (r && r.ok) ? 'ok' : 'err');
                });
              }
            },
            '连接 VTS'
          ),
          h(
            Button,
            {
              size: 'sm',
              onClick: function () {
                api('/embodiment/vts/disconnect', { method: 'POST', body: {} }).then(function (r) {
                  if (r && r.status) setVts(r.status);
                  props.toast('已断开 VTS');
                });
              }
            },
            '断开'
          )
        ),
        h(
          Row,
          { label: '外部协议适配器与安全 Webhook (Open-LLM-VTuber / AIRI)' },
          h(Tag, null, adapterOut && adapterOut.status ? ('格式 ' + adapterOut.status.webhookFormat + ' · 已发 ' + (adapterOut.status.sentCount || 0)) : '就绪'),
          h(
            Button,
            {
              size: 'sm',
              onClick: function () {
                api('/embodiment/adapters/preview').then(function (r) {
                  if (r && r.ok) {
                    setAdapterOut(function (prev) { return Object.assign({}, prev || {}, { formats: r.formats }); });
                    props.toast('已生成 Open-LLM-VTuber / AIRI 封包预览');
                  }
                });
              }
            },
            '预览兼容封包'
          ),
          h(
            Button,
            {
              size: 'sm',
              onClick: function () {
                api('/embodiment/adapters/test-webhook', { method: 'POST', body: { text: '测试外部 Webhook 桥接' } }).then(function (r) {
                  setAdapterOut(function (prev) { return Object.assign({}, prev || {}, { testResult: r }); });
                  props.toast((r && r.ok) ? 'Webhook 推送成功' : ((r && r.error) || '未配置 Webhook'), (r && r.ok) ? 'ok' : 'warn');
                });
              }
            },
            '测试 Webhook'
          )
        ),
        adapterOut && (adapterOut.formats || adapterOut.testResult) &&
          h(Row, { stack: true, label: '协议封包 / Webhook 调试输出' }, h('pre', { className: 'fc-code' }, JSON.stringify({ formats: adapterOut.formats || null, testResult: adapterOut.testResult || null }, null, 2))),
        h(
          Row,
          { label: '当前灵魂状态快照' },
          h(Tag, { tone: 'ok' }, '阶段 ' + (snap.phase || 'idle')),
          h(Tag, null, '情绪 ' + (snap.emotion || 'calm')),
          h(Tag, null, '心情 ' + (snap.moodPct !== undefined ? snap.moodPct : 62) + '%'),
          h(Tag, null, '活跃订阅 ' + ((bus && bus.subscribers) || 0)),
          snap.bubbleText && h(Tag, null, '气泡: ' + String(snap.bubbleText).slice(0, 28))
        )
      );
    }

    function Ccv3CodecDrawer(props) {
      var rawState = React.useState('');
      var rawText = rawState[0];
      var setRawText = rawState[1];
      var outState = React.useState(null);
      var out = outState[0];
      var setOut = outState[1];

      function runImport(dryRun) {
        if (!rawText.trim()) return props.toast('请先导出或粘贴 CCv3 角色卡 JSON', 'err');
        api('/persona/ccv3/import', { method: 'POST', body: { raw: rawText.trim(), dryRun: dryRun } }).then(function (r) {
          if (r && r.ok) {
            setOut(r);
            props.toast(dryRun ? ('预检完成：词条 ' + r.importedEntries + ' 条') : ('已写入角色设定与 ' + r.importedEntries + ' 条世界书'));
            if (!dryRun && props.onReload) props.onReload();
          } else {
            props.toast((r && r.error) || '解析失败', 'err');
          }
        });
      }

      return h(
        Group,
        {
          title: 'CCv3 角色卡互通 (SillyTavern PNG / JSON)',
          desc: '无损导入导出 Character Card V3，含世界书与人设参数，支持先预检后写入（默认收起）',
          collapsible: true,
          defaultOpen: false,
          badge: 'chara_card_v3',
          extra: h(
            'div',
            { className: 'fc-row-ctrl' },
            h(
              Button,
              {
                size: 'sm',
                onClick: function () {
                  api('/persona/ccv3/export?format=json').then(function (r) {
                    if (r && r.ok && r.card) {
                      setRawText(JSON.stringify(r.card, null, 2));
                      setOut({ exported: true, spec: r.card.spec, entries: r.card.data && r.card.data.character_book && r.card.data.character_book.entries ? r.card.data.character_book.entries.length : 0 });
                      props.toast('已导出当前 CCv3 JSON 到下方文本框');
                    }
                  });
                }
              },
              '导出 CCv3 JSON'
            ),
            h('a', { className: 'fc-btn', href: '/api/plugins/fish-core/persona/ccv3/export?format=png', target: '_blank', rel: 'noreferrer' }, '下载 CCv3 PNG 卡')
          )
        },
        h(
          Row,
          { stack: true, label: '导入或检验 CCv3 JSON' },
          h('textarea', {
            className: 'fc-area',
            rows: 4,
            value: rawText,
            placeholder: '点右上角「导出 CCv3 JSON」体验结构，或粘贴外部 CCv2/CCv3 角色卡 JSON…',
            onChange: function (e) { setRawText(e.target.value); }
          }),
          h(
            'div',
            { className: 'fc-row-ctrl' },
            h(Button, { size: 'sm', onClick: function () { runImport(true); } }, '预检导入 (Dry-Run)'),
            h(Button, { size: 'sm', tone: 'primary', onClick: function () { runImport(false); } }, '确认写入人设与世界书')
          )
        ),
        out &&
          h(
            Row,
            { stack: true, label: 'CCv3 编解码结果' },
            h('pre', { className: 'fc-code' }, JSON.stringify(out, null, 2))
          )
      );
    }

    function CognitiveCoreDrawer(props) {
      var stState = React.useState(null);
      var status = stState[0];
      var setStatus = stState[1];
      var radState = React.useState(null);
      var radar = radState[0];
      var setRadar = radState[1];
      var metricsState = React.useState(null);
      var evalM = metricsState[0];
      var setEvalM = metricsState[1];
      var fbcState = React.useState(null);
      var fbc = fbcState[0];
      var setFbc = fbcState[1];

      function loadCognitive() {
        api('/cognitive/status').then(function (r) { if (r && r.ok) setStatus(r); });
        api('/cognitive/radar').then(function (r) { if (r && r.ok) setRadar(r.radar); });
        api('/eval/metrics').then(function (r) { if (r && r.ok) setEvalM(r); });
        api('/cognition/telemetry').then(function (r) { if (r && r.ok) setFbc(r); });
      }
      function patchFbcConfig(patch, msg) {
        var cur = (fbc && fbc.config) || {};
        var next = Object.assign({}, cur, patch);
        api('/config', { method: 'POST', body: { cognitionLoop: next } }).then(function (r) {
          if (r && r.ok) {
            props.toast(msg || '已更新仿生认知闭环配置');
            loadCognitive();
          } else {
            props.toast((r && r.error) || '保存失败', 'err');
          }
        });
      }
      React.useEffect(loadCognitive, []);

      return h(
        Group,
        {
          title: '认知内核：睡眠简报与统计 Antislop 雷达（Track B）',
          desc: 'Letta Sleep-Time 心境简报、CORE 三态信念待审、1B 小脑适配器与 N-gram 去套话雷达（默认收起）',
          collapsible: true,
          defaultOpen: false,
          badge: status ? ('待审信念 ' + (status.deferred || 0) + ' · 样本 ' + ((radar && radar.samples) || 0)) : '认知内核',
          extra: h(
            'div',
            { className: 'fc-row-ctrl' },
            h(Button, { size: 'sm', onClick: loadCognitive }, '刷新认知态'),
            h(
              Button,
              {
                size: 'sm',
                tone: 'primary',
                onClick: function () {
                  api('/cognitive/sleep', { method: 'POST', body: { force: true } }).then(function (r) {
                    if (r && r.ok) {
                      props.toast('已更新 L2 睡眠预计算简报');
                      loadCognitive();
                    } else {
                      props.toast((r && r.error) || '生成失败', 'err');
                    }
                  });
                }
              },
              '立即生成睡眠简报'
            )
          )
        },
        h(
          Row,
          { label: '认知子系统状态' },
          h(Tag, null, '1B 小脑: ' + ((status && status.cerebellum && (typeof status.cerebellum === 'string' ? status.cerebellum : (status.cerebellum.mode || 'enabled'))) || 'disabled')),
          h(Tag, { tone: 'accent' }, '待审信念: ' + ((status && status.deferred) || 0) + ' 条'),
          h(Tag, null, '睡眠简报: ' + (status && status.briefAt ? '已就绪' : '尚无')),
          evalM && h(Tag, { tone: (evalM.phraseAlerts || 0) > 0 ? 'warn' : 'ok' }, 'Antislop 样本 ' + (evalM.samples || 0) + ' · 词警 ' + (evalM.phraseAlerts || 0) + ' · 句警 ' + (evalM.shapeAlerts || 0))
        ),
        radar &&
          h(
            Row,
            { stack: true, label: 'Antislop 雷达分布快照' },
            h('pre', { className: 'fc-code' }, JSON.stringify(radar, null, 2))
          ),
        fbc && fbc.regions &&
          h(
            Row,
            { stack: true, label: 'FBC-Loop 五脑区脱敏实时遥测环（零额外算力 · 不含私聊原文）' },
            (function () {
              var rg = fbc.regions;
              var sal = Math.max(0, Math.min(1, Number((rg.amygdala && rg.amygdala.salience) || 0)));
              var dmnC = Math.max(0, Math.min(1, Number((rg.dmn && rg.dmn.charge) || 0)));
              var capN = Number((rg.hippocampus && rg.hippocampus.activeCaptures) || 0);
              var cfgL = fbc.config || {};
              var ringNodes = [
                { label: '海马体', cx: 110, cy: 26, val: '标' + ((rg.hippocampus && rg.hippocampus.activeTags) || 0) + '/捕' + capN, hot: capN > 0 },
                { label: '杏仁核', cx: 188, cy: 76, val: 'S=' + sal.toFixed(2), hot: sal >= 0.62 },
                { label: 'DMN', cx: 158, cy: 156, val: Math.round(dmnC * 100) + '%', hot: dmnC >= 0.7 },
                { label: '前额叶', cx: 62, cy: 156, val: String((rg.pfc && rg.pfc.action) || 'idle').slice(0, 8), hot: Boolean(rg.pfc && rg.pfc.lastCredit !== 0) },
                { label: '主模型', cx: 32, cy: 76, val: String((rg.model && rg.model.tier) || 'auto').slice(0, 6), hot: true }
              ];
              return h(
                'div',
                { style: { display: 'flex', flexWrap: 'wrap', gap: '16px', alignItems: 'center' } },
                h(
                  'svg',
                  { width: 220, height: 184, viewBox: '0 0 220 184', 'aria-label': '五脑区认知闭环状态环' },
                  h('circle', { cx: 110, cy: 96, r: 72, fill: 'none', stroke: 'currentColor', strokeOpacity: 0.16, strokeWidth: 2, strokeDasharray: '4 4' }),
                  ringNodes.map(function (n, idx) {
                    return h(
                      'g',
                      { key: idx },
                      h('circle', { cx: n.cx, cy: n.cy, r: 22, fill: n.hot ? '#0f766e' : '#334155', fillOpacity: n.hot ? 0.9 : 0.65 }),
                      h('text', { x: n.cx, y: n.cy - 2, textAnchor: 'middle', fill: '#f8fafc', fontSize: 10 }, n.label),
                      h('text', { x: n.cx, y: n.cy + 11, textAnchor: 'middle', fill: '#cbd5e1', fontSize: 8 }, n.val)
                    );
                  })
                ),
                h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: '8px', minWidth: '220px' } },
                  h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '6px' } },
                    h(Tag, { tone: cfgL.enabled !== false ? 'ok' : 'default' }, cfgL.enabled !== false ? '闭环已开启' : '闭环已关闭'),
                    h(Tag, null, '撤回账本 ' + ((rg.hippocampus && rg.hippocampus.revokedCaptures) || 0)),
                    h(Tag, null, 'EVC ' + Number((rg.pfc && rg.pfc.evcScore) || 0).toFixed(2)),
                    h(Tag, null, '信用 ' + Number((rg.pfc && rg.pfc.lastCredit) || 0).toFixed(2)),
                    h(Tag, { tone: 'accent' }, (rg.dmn && rg.dmn.polishMode) === 'flash_cap_1' ? 'DMN: 每日1次Flash润色' : 'DMN: 零LLM')
                  ),
                  h('div', { className: 'fc-row-ctrl' },
                    h(Button, {
                      size: 'sm',
                      onClick: function () { patchFbcConfig({ enabled: cfgL.enabled === false }, cfgL.enabled === false ? '已启用 FBC-Loop' : '已暂停 FBC-Loop'); }
                    }, cfgL.enabled === false ? '启用闭环' : '暂停闭环'),
                    h(Button, {
                      size: 'sm',
                      onClick: function () {
                        var nextCap = (Number(cfgL.dmnFlashPolishDailyCap) || 0) >= 1 ? 0 : 1;
                        patchFbcConfig({ dmnFlashPolishDailyCap: nextCap }, nextCap ? '已开启 DMN 每日至多1次 Flash 润色' : '已切换 DMN 为完全零 LLM');
                      }
                    }, (Number(cfgL.dmnFlashPolishDailyCap) || 0) >= 1 ? '切回零 LLM' : '开启每日1次润色')
                  )
                )
              );
            })()
          )
      );
    }

    function SoulCapsuleDrawer(props) {
      var pwdState = React.useState('');
      var passphrase = pwdState[0];
      var setPassphrase = pwdState[1];
      var rawState = React.useState('');
      var rawCap = rawState[0];
      var setRawCap = rawState[1];
      var outState = React.useState(null);
      var capOut = outState[0];
      var setCapOut = outState[1];

      function runCapsuleImport(dryRun) {
        if (!rawCap.trim()) return props.toast('请先导出或粘贴 .fishsoul.json 灵魂胶囊', 'err');
        api('/shared/capsule/import', {
          method: 'POST',
          body: { capsule: rawCap.trim(), passphrase: passphrase, dryRun: dryRun }
        }).then(function (r) {
          if (r && r.ok) {
            setCapOut(r);
            props.toast(dryRun ? ('校验通过：世界书 +' + r.imported.worldbookAdded + ' · 暗号 +' + r.imported.jokesAdded) : ('已恢复灵魂胶囊：' + r.imported.personaName));
            if (!dryRun && props.onReload) props.onReload();
          } else {
            props.toast((r && r.error) || '胶囊校验/恢复失败', 'err');
          }
        });
      }

      return h(
        Group,
        {
          title: '便携加密灵魂胶囊 (.fishsoul.json)',
          desc: 'SHA-256 完整性防篡改 + 可选 AES-256-GCM 口令加密跨机打包迁移，自动剔除 API 密钥与群聊隐私（默认收起）',
          collapsible: true,
          defaultOpen: false,
          badge: 'AES-256-GCM',
          extra: h(
            Button,
            {
              size: 'sm',
              tone: 'primary',
              onClick: function () {
                api('/shared/capsule/export', { method: 'POST', body: { passphrase: passphrase } }).then(function (r) {
                  if (r && r.ok && r.capsule) {
                    setRawCap(JSON.stringify(r.capsule, null, 2));
                    setCapOut({ exported: true, encrypted: r.capsule.encrypted, sha256: r.capsule.sha256 });
                    props.toast(r.capsule.encrypted ? '已生成 AES-256-GCM 加密灵魂胶囊' : '已生成明文校验灵魂胶囊');
                  }
                });
              }
            },
            '导出灵魂胶囊'
          )
        },
        h(
          Row,
          { label: '可选加密/解密口令 (留空则明文 + SHA-256)' },
          h(Input, {
            value: passphrase,
            type: 'password',
            width: '220px',
            placeholder: '输入加密/解密口令…',
            onChange: setPassphrase
          })
        ),
        h(
          Row,
          { stack: true, label: '胶囊内容 (.fishsoul.json)' },
          h('textarea', {
            className: 'fc-area',
            rows: 4,
            value: rawCap,
            placeholder: '点击右上角「导出灵魂胶囊」，或粘贴迁移过来的 .fishsoul.json…',
            onChange: function (e) { setRawCap(e.target.value); }
          }),
          h(
            'div',
            { className: 'fc-row-ctrl' },
            h(Button, { size: 'sm', onClick: function () { runCapsuleImport(true); } }, '校验/预检 (Dry-Run)'),
            h(Button, { size: 'sm', tone: 'primary', onClick: function () { runCapsuleImport(false); } }, '确认恢复导入')
          )
        ),
        capOut &&
          h(
            Row,
            { stack: true, label: '灵魂胶囊校验与导入结果' },
            h('pre', { className: 'fc-code' }, JSON.stringify(capOut, null, 2))
          )
      );
    }

    function OnboardingWizardModal(props) {
      var existing = props.identityEstablished || (props.config && props.config.ui && props.config.ui.onboardingCompleted);
      var stepState = React.useState(existing ? 4 : 1);
      var step = stepState[0];
      var setStep = stepState[1];
      var fishNameState = React.useState((props.config && props.config.persona && props.config.persona.name) || '小鱼');
      var masterNameState = React.useState((props.config && props.config.persona && props.config.persona.masterName) || '你');
      var tplState = React.useState('daily_buddy');
      var startState = React.useState('stranger');
      var profState = React.useState((props.config && props.config.runtime && props.config.runtime.profile) || 'core');
      var capState = React.useState(existing ? String((props.config.budget || {}).dailyCapRmb || 0) : '2');
      var deskProState = React.useState(Boolean(props.config && props.config.proactive && props.config.proactive.enabled &&
        props.config.safePush && props.config.safePush.enabled && props.config.safePush.desktop && props.config.safePush.desktop.enabled));
      var busyState = React.useState(false);

      function finish() {
        busyState[1](true);
        api('/onboarding/complete', {
          method: 'POST',
          body: {
            fishName: fishNameState[0],
            masterName: masterNameState[0],
            templateId: tplState[0],
            relationStartMode: startState[0],
            runtimeProfile: profState[0],
            dailyCapRmb: Number(capState[0]) >= 0 ? Number(capState[0]) : 2,
            enableDesktopProactive: deskProState[0]
          }
        }).then(function (r) {
          busyState[1](false);
          if (r && r.ok) {
            if (props.toast) props.toast(r.preservedIdentity ? '已更新运行设置，原有角色卡和关系不变' : '欢迎来到小鱼的房间', 'ok');
            if (props.onDone) props.onDone();
          } else {
            if (props.toast) props.toast((r && r.error) || '设置失败', 'err');
          }
        });
      }

      function dismiss() {
        if (props.onClose) props.onClose();
      }

      return h('div', { className: 'fc-onboard-backdrop', role: 'dialog', 'aria-modal': 'true', 'aria-label': '领养小鱼引导' },
        h('div', { className: 'fc-onboard-card' },
          h('div', { className: 'fc-onboard-head' },
            h('div', null,
              h('div', { className: 'fc-life-kicker' }, existing ? '沿用当前角色卡和关系' : '领养向导 · 第 ' + step + ' / 4 步'),
              h('h2', { className: 'fc-onboard-title' },
                step === 1 ? '给她起个名字，也定好怎么叫你' :
                step === 2 ? '选一种相处底色' :
                step === 3 ? '选你们怎么开始' :
                '选一档安心节奏和预算'
              )
            ),
            h(Button, { size: 'sm', onClick: dismiss }, '稍后再说')
          ),
          !existing && h('div', { className: 'fc-onboard-dots' }, [1, 2, 3, 4].map(function (n) {
            return h('span', { key: n, className: 'fc-onboard-dot', 'data-active': n <= step ? '1' : '0' });
          })),
          step === 1 && h('div', { className: 'fc-onboard-body' },
            h('label', { className: 'fc-life-field' },
              h('span', null, '小鱼叫什么'),
              h(Input, { value: fishNameState[0], onChange: fishNameState[1], placeholder: '比如：小鱼、阿汐、蓝鲸' })
            ),
            h('label', { className: 'fc-life-field' },
              h('span', null, '她平时怎么称呼你（不想被叫主人就留“你”或昵称）'),
              h(Input, { value: masterNameState[0], onChange: masterNameState[1], placeholder: '你 / 阿晴 / 小橘' })
            )
          ),
          step === 2 && h('div', { className: 'fc-onboard-body fc-life-choice-grid' },
            [
              { id: 'daily_buddy', title: '陆然 · 清淡日常搭子', desc: '不端着、像熟人朋友，适合下班随便聊两句。' },
              { id: 'quiet_listener', title: '林屿 · 安静倾听者', desc: '说话温和克制，不抢着给大道理，累了适合待着。' },
              { id: 'whale_girl', title: '鲸鱼娘 · 灵动傲娇伙伴', desc: '带一点小脾气和表情包默契（默认已关闭 80 级串子）。' }
            ].map(function (item) {
              return h('button', {
                key: item.id, type: 'button', className: 'fc-life-choice',
                'data-active': tplState[0] === item.id ? 'true' : 'false',
                onClick: function () { tplState[1](item.id); }
              }, h('strong', null, item.title), h('span', null, item.desc));
            })
          ),
          step === 3 && h('div', { className: 'fc-onboard-body fc-life-choice-grid' },
            [
              { id: 'stranger', title: '初次相遇 · 从零养熟', desc: '从陌生好奇开始，慢慢攒出共同回忆、小习惯和默契。' },
              { id: 'familiar', title: '老朋友 · 直接熟络', desc: '适合想开箱就获得轻松熟悉陪伴感的用户。' }
            ].map(function (item) {
              return h('button', {
                key: item.id, type: 'button', className: 'fc-life-choice',
                'data-active': startState[0] === item.id ? 'true' : 'false',
                onClick: function () { startState[1](item.id); }
              }, h('strong', null, item.title), h('span', null, item.desc));
            })
          ),
          step === 4 && h('div', { className: 'fc-onboard-body' },
            h('div', { className: 'fc-life-choice-grid' },
              [
                { id: 'core', title: 'Core 轻量（预估 ¥5–15/月）', desc: '开口才聊 + 可靠记忆，后台几乎零开销。' },
                { id: 'living', title: 'Living 完整陪伴（预估 ¥25–60/月）', desc: '带自己的作息、小追求、日记和偶尔主动冒泡。' },
                { id: 'lab', title: 'Lab 实验全开（预估 ¥80+/月）', desc: '开启深度复盘、群学习与多模态联动。' }
              ].map(function (item) {
                return h('button', {
                  key: item.id, type: 'button', className: 'fc-life-choice',
                  'data-active': profState[0] === item.id ? 'true' : 'false',
                  onClick: function () { profState[1](item.id); }
                }, h('strong', null, item.title), h('span', null, item.desc));
              })
            ),
            h('div', { className: 'fc-life-row' },
              h('label', { className: 'fc-life-field', style: { flex: 1 } },
                h('span', null, '每日预算上限（元，填 0 不限；超出仅暂停后台任务）'),
                h(Input, { type: 'number', value: capState[0], onChange: capState[1], placeholder: '2' })
              ),
              !existing && h('div', { className: 'fc-life-toggle-line' },
                h(Switch, { checked: deskProState[0], onChange: deskProState[1], label: '允许桌面主动冒泡' }),
                h('span', null, '不接 QQ 也允许她偶尔轻声打招呼')
              )
            )
          ),
          h('div', { className: 'fc-onboard-foot' },
            !existing && step > 1 ? h(Button, { onClick: function () { setStep(step - 1); } }, '上一步') : h('span', null),
            step < 4
              ? h(Button, { tone: 'primary', onClick: function () { setStep(step + 1); } }, '下一步')
              : h(Button, { tone: 'primary', disabled: busyState[0], onClick: finish }, busyState[0] ? '正在布置房间…' : '进去看她')
          )
        )
      );
    }

    function RoomPage(props) {
      var state = React.useState(null);
      var page = state[0];
      var revision = React.useRef(0);
      function close() {
        revision.current++;
        state[1](null);
      }
      React.useEffect(function () {
        function onHide() { if (document.hidden) close(); }
        document.addEventListener('visibilitychange', onHide);
        return function () {
          revision.current++;
          document.removeEventListener('visibilitychange', onHide);
        };
      }, []);
      function turn() {
        if (page) return close();
        var id = ++revision.current;
        state[1]({ loading: true });
        api(props.arcId ? '/room/margin?arcId=' + encodeURIComponent(props.arcId) : '/room/consolidation').then(function (r) {
          if (revision.current === id) state[1](r && r.ok ? r : { unavailable: true });
        }).catch(function () {
          if (revision.current === id) state[1]({ unavailable: true });
        });
      }
      var title = props.arcId ? '页边的变化' : '翻翻记忆小目录';
      var line = { margin: 0, lineHeight: 1.7, fontSize: '13px', overflowWrap: 'anywhere' };
      function content() {
        if (page.loading) return '正在翻页…';
        if (page.unavailable) return '这一页暂时打不开。';
        var m = page.margin;
        if (props.arcId) {
          if (!m) return '这版没有可对照的改动。';
          var photo = m.type === 'contrast';
          return h('div', null,
            h('strong', null, photo ? '换了一条色带' : '和「' + m.pivot + '」同页的那张'),
            h('p', { style: line }, '原稿　' + m.old + (photo ? ' · 明暗相差 ' + m.oldJump + ' 级' : '')),
            h('p', { style: line }, '试稿　' + m.new + (photo ? ' · 明暗相差 ' + m.newJump + ' 级' : ''))
          );
        }
        var r = page.review;
        if (!r || !r.enabled) return '睡前整理已关闭。';
        var topics = r.directory.topics;
        var open = r.directory.openItems;
        return h('div', null,
          h('strong', null, r.lastAt ? '上次整理 · ' + fmtTime(r.lastAt) : '还没有睡前整理记录'),
          h('p', { style: line }, r.quiet ? '过去一天没有新的依据，先照旧。' : '过去一天，' +
            [r.feedback && r.feedback + ' 条反馈保留原话', r.impressions && r.impressions + ' 个印象可以再想想',
              r.pending && '有些旧印象还不确定'].filter(Boolean).join('，') + '。'),
          r.pending > 0 && h('p', { style: line }, '有 ' + r.pending + ' 处前后不一样，先不下结论。'),
          r.archive > 0 && h('p', { style: line }, '有 ' + r.archive + ' 条旧事可收起，这里不会改动它们。'),
          topics.length > 0 && h('p', { style: line }, '聊过的事　' + topics.join('、')),
          open.length > 0 && h('p', { style: line }, '还没收尾　' + open.join('、'))
        );
      }
      return h('div', { style: { marginTop: '4px' } },
        h('button', { type: 'button', 'aria-expanded': Boolean(page), onClick: turn,
          style: { cursor: 'pointer', color: 'var(--fc-accent)', border: 'none', background: 'transparent',
            padding: '5px 0', fontSize: '13px', textAlign: 'left' } }, title + (page ? '  －' : '  ＋')),
        page && h('div', { 'aria-live': 'polite', className: 'fc-life-sub',
          style: { marginTop: '6px', paddingLeft: '10px', borderLeft: '2px solid var(--fc-accent)' } }, content())
      );
    }

    function LifeFishRoomTab(props) {
      var roomState = React.useState(null);
      var room = roomState[0];
      var forkTextState = React.useState('');
      var forkTopicState = React.useState('');
      var noteOpenState = React.useState(false);
      var marginState = React.useState(false);
      var roomRequest = React.useRef(0);
      var canCompare = Boolean(room && room.privatePanel && room.runtimeProfile && room.runtimeProfile.lifeClock);

      function loadRoom() {
        var id = ++roomRequest.current;
        roomState[1](null);
        marginState[1](false);
        api('/room/snapshot').then(function (r) {
          if (id === roomRequest.current && r && r.ok) roomState[1](r);
        }).catch(function () { /* 房间暂不可用时不保留上一次的私域对照 */ });
      }
      React.useEffect(loadRoom, [props.syncId]);

      function keepCompany() {
        api('/room/keep-company', { method: 'POST', body: {} }).then(function (r) {
          if (r && r.ok) props.toast(r.message || '安静陪她待了一会儿', 'ok');
        });
      }

      function toggleGentle(next) {
        api('/tuning/gentle', { method: 'POST', body: { enabled: next, hours: 12 } }).then(function (r) {
          if (r && r.ok) {
            props.toast(next ? '已切换为 12 小时温和陪伴模式' : '已恢复平常相处节奏', 'ok');
            loadRoom();
          }
        });
      }

      function toggleHibernation(next) {
        var hib = (props.config && props.config.hibernation) || {};
        props.onSaveConfig({
          hibernation: { enabled: next, until: next ? Date.now() + 7 * 86400000 : 0, reason: hib.reason || hib.note || '这几天比较忙，暂离休息' }
        }, next ? '已开启暂离休眠，不会催你也不会算冷落' : '欢迎回来，已结束休眠');
      }

      function sendFork() {
        var txt = String(forkTextState[0] || '').trim();
        if (!txt) return;
        var showMargin = canCompare && marginState[0];
        marginState[1](false);
        api('/pursuits/fork', { method: 'POST', body: { topicHint: forkTopicState[0], userText: txt, forkCause: 'user_suggestion', showMargin: showMargin } }).then(function (r) {
          if (r && r.ok) {
            props.toast(r.summary || '你的主意放进她的小计划里了', 'ok');
            forkTextState[1]('');
            loadRoom();
          } else {
            props.toast((r && r.error) || '暂时没法记录', 'err');
          }
        });
      }

      var snap = (room && room.snapshot) || { activePursuits: [], deskObjects: [], todayMoments: [], pendingNote: null, milestones: [] };
      var usage = (room && room.usageSummary) || {};
      var budget = usage.budget || {};
      var cap = Number(budget.dailyCapRmb || 0);
      var spent = Number(budget.spentToday || 0);
      var pct = cap > 0 ? Math.min(100, Math.round((spent / cap) * 100)) : 0;
      var hibActive = Boolean(room && room.hibernation && room.hibernation.active);

      return h('div', { className: 'fc-life-stack' },
        h('section', { className: 'fc-tank-hero' },
          h(TidalScene, null),
          h('div', { className: 'fc-tank-content' },
            h('div', { className: 'fc-life-kicker' }, (room && room.personaName ? room.personaName : '小鱼') + '的房间 · 不用说话也能待一会儿'),
            h('h2', { className: 'fc-tank-activity' }, snap.currentActivity || '正安静待在水里发呆。'),
            h('p', { className: 'fc-tank-note' }, snap.statusExplanation || '她今天状态平稳，安安静静待在房间里。'),
            h('div', { className: 'fc-tank-actions' },
              snap.pendingNote && h(Button, { tone: 'primary', onClick: function () { noteOpenState[1](!noteOpenState[0]); } }, noteOpenState[0] ? '收起纸条' : '看看纸条'),
              h(Button, { onClick: keepCompany }, '陪她一会儿'),
              h(Button, { onClick: function () { props.onGoLife('memory'); } }, '她记得的我')
            ),
            noteOpenState[0] && snap.pendingNote && h('div', { className: 'fc-paper-note' },
              h('strong', null, '桌角的小纸条'),
              h('p', null, snap.pendingNote.draft_text || snap.pendingNote.topic)
            )
          )
        ),
        room && room.fadingCount > 0 && h('div', { className: 'fc-gentle-banner' },
          h('span', null, '有 ' + room.fadingCount + ' 条很久没提起的回忆快记不太清了，要不要去帮她留住？'),
          h(Button, { size: 'sm', onClick: function () { props.onGoLife('memory'); } }, '去看看')
        ),
        h('div', { className: 'fc-life-grid-2' },
          h('section', { className: 'fc-life-card' },
            h('div', { className: 'fc-life-card-head' }, h('h3', null, '此刻相处状态'), h('span', { className: 'fc-pill' }, (room && room.runtimeProfile && room.runtimeProfile.profile ? room.runtimeProfile.profile.toUpperCase() : 'CORE'))),
            h('div', { className: 'fc-life-toggle-row' },
              h('div', null, h('strong', null, '今天累了 · 温和陪伴'), h('div', { className: 'fc-life-sub' }, '收起嘴硬打趣，安静柔和陪你 12 小时')),
              h(Switch, { checked: Boolean(room && room.gentleModeActive), onChange: toggleGentle, label: '温和陪伴模式' })
            ),
            h('div', { className: 'fc-life-toggle-row' },
              h('div', null, h('strong', null, '这几天很忙 · 暂离休眠'), h('div', { className: 'fc-life-sub' }, '暂停后台任务与主动打扰，不算冷落')),
              h(Switch, { checked: hibActive, onChange: toggleHibernation, label: '暂离休眠模式' })
            ),
            h('div', { className: 'fc-budget-box' },
              h('div', { className: 'fc-budget-line' },
                h('span', null, '今日花费 ¥' + spent.toFixed(4)),
                h('span', null, cap > 0 ? '上限 ¥' + cap.toFixed(2) + '/天' : '未设上限')
              ),
              cap > 0 && h('div', { className: 'fc-progress-track' }, h('div', { className: 'fc-progress-fill', style: { width: pct + '%' } })),
              h('div', { className: 'fc-life-sub' }, '按当前节奏预估本月约 ¥' + Number(usage.projectedMonthlyCny || 0).toFixed(2))
            )
          ),
          h('section', { className: 'fc-life-card' },
            h('div', { className: 'fc-life-card-head' }, h('h3', null, '她正在琢磨的事'), h('span', { className: 'fc-life-sub' }, (snap.activePursuits || []).length + ' 件进行中')),
            (snap.activePursuits || []).length === 0
              ? h('p', { className: 'fc-life-empty' }, '她现在没有忙着什么长线小目标，随时可以给她一个灵感或聊点喜欢的事。')
              : (snap.activePursuits || []).map(function (arc) {
                  return h('div', { key: arc.id, className: 'fc-pursuit-item' },
                    h('div', { className: 'fc-budget-line' },
                      h('strong', null, arc.title),
                      h('span', null, Math.round(Number(arc.progress || 0)) + '%')
                    ),
                    h('div', { className: 'fc-progress-track' }, h('div', { className: 'fc-progress-fill', style: { width: Math.min(100, Math.round(Number(arc.progress || 0))) + '%' } })),
                    arc.friction_note && h('div', { className: 'fc-life-sub' }, '卡壳点：' + arc.friction_note)
                  );
                }),
            h('div', { className: 'fc-life-inline-form' },
              h(Input, { value: forkTopicState[0], onChange: function (topic) { marginState[1](false); forkTopicState[1](topic); }, placeholder: '话题：拼图/晚霞', width: '130px' }),
              h(Input, { value: forkTextState[0], onChange: forkTextState[1], placeholder: '提个点子或留件礼物…' }),
              h(Button, { size: 'sm', tone: 'primary', onClick: sendFork }, '参与一下')
            ),
            canCompare && h('label', { className: 'fc-life-toggle-line' },
              h('input', { type: 'checkbox', checked: marginState[0], onChange: function (e) { marginState[1](e.target.checked); } }),
              h('span', null, '只为这版纸样保留对照 · 本机可看 30 天，收回建议就不再显示')
            )
          )
        ),
        h('div', { className: 'fc-life-grid-2' },
          h('section', { className: 'fc-life-card' },
            h('h3', null, '桌角与房间里的物件'),
            (snap.deskObjects || []).length === 0
              ? h('p', { className: 'fc-life-empty' }, '桌面还空空的，一起完成的小故事或你送的照片会留在这里。')
              : h('div', { className: 'fc-chip-grid' }, (snap.deskObjects || []).map(function (o) {
                  return h('div', { key: o.id, className: 'fc-desk-obj' }, h('strong', null, o.title), h('span', null, o.detail || o.placement),
                    canCompare && o.hasMargin && h(RoomPage, { arcId: o.origin_ref, key: snap.generatedAt }));
                }))
          ),
          h('section', { className: 'fc-life-card' },
            h('h3', null, '今天的小事'),
            (snap.todayMoments || []).length === 0
              ? h('p', { className: 'fc-life-empty' }, '今天很安静，还没记下什么特别的小事。')
              : h('ul', { className: 'fc-moment-list' }, (snap.todayMoments || []).map(function (m) {
                  return h('li', { key: m.id }, h('span', null, m.title), h('small', null, fmtTime(m.created_at)));
                })),
            room && room.privatePanel && h(RoomPage, { key: snap.generatedAt })
          )
        )
      );
    }

    function LifeStoryTab(props) {
      var msState = React.useState([]);
      var arcState = React.useState([]);
      var artState = React.useState([]);
      React.useEffect(function () {
        api('/milestones').then(function (r) { if (r && r.ok) msState[1](r.items || []); });
        api('/pursuits').then(function (r) { if (r && r.ok) arcState[1](r.items || []); });
        api('/shared/overview').then(function (r) { if (r && r.ok) artState[1](r.items || r.artifacts || []); });
      }, [props.syncId]);

      return h('div', { className: 'fc-life-stack' },
        h('section', { className: 'fc-life-card' },
          h('div', { className: 'fc-life-card-head' }, h('h3', null, '成长里程碑'), h('span', { className: 'fc-life-sub' }, '记录那些值得记住的变化，没有经验条与打卡任务')),
          msState[0].length === 0
            ? h('p', { className: 'fc-life-empty' }, '故事刚刚开始，第一次相遇、共同作品和习惯发现都会留在这里。')
            : h('ul', { className: 'fc-timeline' }, msState[0].map(function (m) {
                return h('li', { key: m.id },
                  h('strong', null, m.title),
                  m.detail && h('p', null, m.detail),
                  h('small', null, fmtTime(m.created_at))
                );
              }))
        ),
        h('div', { className: 'fc-life-grid-2' },
          h('section', { className: 'fc-life-card' },
            h('h3', null, '共同作品与手账'),
            artState[0].length === 0
              ? h('p', { className: 'fc-life-empty' }, '还没留下共同故事或收藏，聊着聊着就可以一起写一段。')
              : artState[0].map(function (a) {
                  return h('div', { key: a.id, className: 'fc-pursuit-item' }, h('strong', null, a.title), h('p', { className: 'fc-life-sub' }, a.detail || ''));
                })
          ),
          h('section', { className: 'fc-life-card' },
            h('h3', null, '她自己的长线小追求'),
            arcState[0].length === 0
              ? h('p', { className: 'fc-life-empty' }, '还没有正在进行的小追求。')
              : arcState[0].map(function (arc) {
                  return h('div', { key: arc.id, className: 'fc-pursuit-item' },
                    h('div', { className: 'fc-budget-line' }, h('strong', null, arc.title), h('span', null, Math.round(Number(arc.progress || 0)) + '% · ' + arc.stage)),
                    arc.crystallized_taste && h('p', { className: 'fc-life-sub' }, '沉淀品味：' + arc.crystallized_taste),
                    arc.outcome_summary && !arc.crystallized_taste && h('p', { className: 'fc-life-sub' }, arc.outcome_summary)
                  );
                })
          )
        )
      );
    }

    function LifeMemoryTab(props) {
      var turnsState = React.useState([]);
      var explainState = React.useState(null);
      var fadingState = React.useState([]);
      var memsState = React.useState([]);
      var qState = React.useState('');
      var evolvedInputState = React.useState('');

      function reload() {
        api('/turn/recent').then(function (r) { if (r && r.ok) turnsState[1](r.items || []); });
        api('/memory/fading').then(function (r) { if (r && r.ok) fadingState[1](r.items || []); });
        api('/inspector/memories?limit=24&q=' + encodeURIComponent(qState[0] || '')).then(function (r) {
          if (r && r.ok) memsState[1](r.items || r.memories || []);
        });
      }
      React.useEffect(reload, [props.syncId]);

      function openExplain(turnId) {
        api('/turn/explain?turnId=' + encodeURIComponent(turnId || '')).then(function (r) {
          if (r && r.ok) explainState[1](r);
          else props.toast((r && r.error) || '暂无该回合的依据记录', 'warn');
        });
      }

      function govern(memoryId, action) {
        var body = { memoryId: memoryId, action: action };
        if (action === 'evolved_now') {
          var next = String(evolvedInputState[0] || '').trim();
          if (!next) { props.toast('请先在输入框填上现在的新情况', 'warn'); return; }
          body.newContent = next;
        }
        api('/turn/govern', { method: 'POST', body: body }).then(function (r) {
          if (r && r.ok) {
            props.toast('已按你的意思调整好记忆策略', 'ok');
            evolvedInputState[1]('');
            reload();
            if (explainState[0] && explainState[0].turnId) openExplain(explainState[0].turnId);
          } else {
            props.toast((r && r.error) || '操作未生效', 'err');
          }
        });
      }

      function setImmortal(memoryId, next) {
        api('/memory/immortal', { method: 'POST', body: { memoryId: memoryId, immortal: next } }).then(function (r) {
          if (r && r.ok) {
            props.toast(next ? '已设为永远记得' : '已取消永久锁定', 'ok');
            reload();
          }
        });
      }

      function setPolicy(memoryId, patch) {
        api('/memory/policy', { method: 'POST', body: { memoryId: memoryId, patch: patch } }).then(function (r) {
          if (r && r.ok) { props.toast('记忆使用边界已更新', 'ok'); reload(); }
        });
      }

      return h('div', { className: 'fc-life-stack' },
        h('section', { className: 'fc-life-card' },
          h('div', { className: 'fc-life-card-head' }, h('h3', null, '你为什么这么说？'), h('span', { className: 'fc-life-sub' }, '核对最近回复真正引用了哪些依据，随时一键纠偏')),
          turnsState[0].length === 0
            ? h('p', { className: 'fc-life-empty' }, '还没有可追溯的对话回执，聊几句后这里就会出现记录。')
            : h('div', { className: 'fc-turn-list' }, turnsState[0].map(function (t) {
                return h('div', { key: t.turnId, className: 'fc-turn-row' },
                  h('div', { className: 'fc-turn-text' }, h('strong', null, t.replyExcerpt || '（本轮对话）'), h('small', null, '引用 ' + t.injectedCount + ' 条 · 静默保护 ' + t.suppressedCount + ' 条 · ' + fmtTime(t.createdAt))),
                  h(Button, { size: 'sm', onClick: function () { openExplain(t.turnId); } }, '你为什么这么说？')
                );
              })),
          explainState[0] && h('div', { className: 'fc-explain-drawer' },
            h('div', { className: 'fc-life-card-head' }, h('strong', null, '本轮依据明细'), h(Button, { size: 'sm', onClick: function () { explainState[1](null); } }, '收起')),
            (explainState[0].citations || []).length === 0
              ? h('p', { className: 'fc-life-empty' }, '这一句没有引用具体长期记忆。')
              : h('div', null,
                  h(Input, { value: evolvedInputState[0], onChange: evolvedInputState[1], placeholder: '若点「以前这样现在变了」，先在这里填新情况…' }),
                  (explainState[0].citations || []).map(function (c) {
                    return h('div', { key: c.memoryId, className: 'fc-citation-card' },
                      h('div', { className: 'fc-citation-meta' }, h('span', { className: 'fc-pill' }, c.epistemicLabel), h('span', null, c.explanation)),
                      h('p', null, c.content),
                      h('div', { className: 'fc-gov-row' },
                        h(Button, { size: 'sm', onClick: function () { govern(c.memoryId, 'misunderstood'); } }, '你理解错了'),
                        h(Button, { size: 'sm', onClick: function () { govern(c.memoryId, 'evolved_now'); } }, '以前这样现在变了'),
                        h(Button, { size: 'sm', onClick: function () { govern(c.memoryId, 'not_my_words'); } }, '这不是我说的'),
                        h(Button, { size: 'sm', onClick: function () { govern(c.memoryId, 'remember_dont_broach'); } }, '记住但别主动提'),
                        h(Button, { size: 'sm', onClick: function () { govern(c.memoryId, 'private_only'); } }, '仅私聊使用'),
                        h(Button, { size: 'sm', tone: 'danger', onClick: function () { govern(c.memoryId, 'forget_all'); } }, '忘掉这件事')
                      )
                    );
                  })
                )
          )
        ),
        fadingState[0].length > 0 && h('section', { className: 'fc-life-card' },
          h('h3', null, '快淡忘的回忆（留住还是顺其自然？）'),
          fadingState[0].map(function (f) {
            return h('div', { key: f.memoryId, className: 'fc-turn-row' },
              h('div', { className: 'fc-turn-text' }, h('strong', null, f.content), h('small', null, '预计约 ' + f.daysUntilFade + ' 天后慢慢淡出')),
              h(Button, { size: 'sm', tone: 'primary', onClick: function () { setImmortal(f.memoryId, true); } }, '永远别忘')
            );
          })
        ),
        h('section', { className: 'fc-life-card' },
          h('div', { className: 'fc-life-card-head' }, h('h3', null, '她记得的事'), h('div', { className: 'fc-life-inline-form' },
            h(Input, { value: qState[0], onChange: qState[1], placeholder: '搜一件事…', width: '180px' }),
            h(Button, { size: 'sm', onClick: reload }, '查找')
          )),
          memsState[0].length === 0
            ? h('p', { className: 'fc-life-empty' }, '还没有匹配的记忆。')
            : memsState[0].map(function (m) {
                var isImm = Boolean(m.immortal);
                return h('div', { key: m.id, className: 'fc-turn-row' },
                  h('div', { className: 'fc-turn-text' },
                    h('strong', null, m.content),
                    h('small', null, (m.scope === 'group' ? '群聊' : '私聊') + (isImm ? ' · 永远记得' : '') + ' · ' + fmtTime(m.created_at))
                  ),
                  h('div', { className: 'fc-gov-row' },
                    h(Button, { size: 'sm', pressed: isImm, onClick: function () { setImmortal(m.id, !isImm); } }, isImm ? '已锁定' : '永远记得'),
                    h(Button, { size: 'sm', onClick: function () { setPolicy(m.id, { canProactivelyMention: false }); } }, '别主动提'),
                    h(Button, { size: 'sm', onClick: function () { setPolicy(m.id, { allowInGroup: false }); } }, '仅私聊')
                  )
                );
              })
        )
      );
    }

    function LifeRelationTab(props) {
      var profState = React.useState(null);
      var slotsState = React.useState({ activeId: null, items: [] });
      var blockQqState = React.useState('');
      var blockGrpState = React.useState('');
      var newSlotIdState = React.useState('');
      var newSlotNameState = React.useState('');

      function reload() {
        api('/relation/profile').then(function (r) { if (r && r.ok) profState[1](r); });
        api('/slots/list').then(function (r) { if (r && r.ok) slotsState[1](r); });
      }
      React.useEffect(reload, [props.syncId]);

      function pickArchetype(id) {
        api('/relation/archetype', { method: 'POST', body: { archetype: id } }).then(function (r) {
          if (r && r.ok) { props.toast('陪伴相处方式已更新', 'ok'); reload(); }
        });
      }

      function blockTarget(kind) {
        var body = kind === 'person' ? { qqUin: blockQqState[0] } : { groupId: blockGrpState[0] };
        api('/shield/block-learning', { method: 'POST', body: body }).then(function (r) {
          if (r && r.ok) {
            props.toast(kind === 'person' ? '已停止学习该联系人' : '已停止学习该群', 'ok');
            if (kind === 'person') blockQqState[1](''); else blockGrpState[1]('');
          } else {
            props.toast((r && r.error) || '格式不对', 'err');
          }
        });
      }

      function createSlot() {
        api('/slots/create', { method: 'POST', body: { id: newSlotIdState[0], name: newSlotNameState[0] } }).then(function (r) {
          if (r && r.ok) {
            props.toast('新鱼缸已建好（独立记忆不串魂）', 'ok');
            newSlotIdState[1](''); newSlotNameState[1]('');
            reload();
          } else {
            props.toast((r && r.error) || '创建失败', 'err');
          }
        });
      }

      function testPush(ch) {
        api('/push/test', { method: 'POST', body: { channel: ch, title: '小鱼试发', text: '这是一条轻声的测试提醒。' } }).then(function (r) {
          props.toast((r && r.ok) ? '已发送测试提醒' : ('未发出：' + ((r && (r.reason || r.error)) || '请先开启开关')), (r && r.ok) ? 'ok' : 'warn');
        });
      }

      var cfg = props.config || {};
      var expr = cfg.expression || {};
      var pushCfg = cfg.safePush || {};
      var arches = (profState[0] && profState[0].archetypes) || [];
      var curArch = (profState[0] && profState[0].profile && profState[0].profile.archetype) || 'emotional_companion';

      return h('div', { className: 'fc-life-stack' },
        h('section', { className: 'fc-life-card' },
          h('div', { className: 'fc-life-card-head' }, h('h3', null, '你们的相处定位（平等无高低）'), h('span', { className: 'fc-life-sub' }, '5 年好朋友不比恋人低一级')),
          h('div', { className: 'fc-life-choice-grid' }, arches.map(function (a) {
            return h('button', {
              key: a.id, type: 'button', className: 'fc-life-choice',
              'data-active': curArch === a.id ? 'true' : 'false',
              onClick: function () { pickArchetype(a.id); }
            }, h('strong', null, a.label), h('span', null, a.desc));
          }))
        ),
        h('div', { className: 'fc-life-grid-2' },
          h('section', { className: 'fc-life-card' },
            h('h3', null, '群聊分寸与「别学这个人」'),
            h('label', { className: 'fc-life-field' },
              h('span', null, '群里被问“你是 AI 吗”时'),
              h(Select, {
                value: expr.groupIdentityMode || 'playful_deflect',
                onChange: function (v) { props.onSaveConfig({ expression: { groupIdentityMode: v } }, '群身份回应方式已更新'); },
                options: [
                  { value: 'playful_deflect', label: '轻松打趣带过（默认沉浸）' },
                  { value: 'honest_in_character', label: '用角色口吻自然坦诚是 AI' },
                  { value: 'owner_only_rp', label: '群里简短友好说明是 AI 助手' }
                ]
              })
            ),
            h('div', { className: 'fc-life-inline-form' },
              h(Input, { value: blockQqState[0], onChange: blockQqState[1], placeholder: 'QQ 号（别学这个人）' }),
              h(Button, { size: 'sm', onClick: function () { blockTarget('person'); } }, '别学这个人')
            ),
            h('div', { className: 'fc-life-inline-form' },
              h(Input, { value: blockGrpState[0], onChange: blockGrpState[1], placeholder: '群号（别学这个群）' }),
              h(Button, { size: 'sm', onClick: function () { blockTarget('group'); } }, '别学这个群')
            )
          ),
          h('section', { className: 'fc-life-card' },
            h('h3', null, '无 QQ 安心触达'),
            h('div', { className: 'fc-life-toggle-row' },
              h('span', null, '启用安全主动通知（受预算与休眠门控）'),
              h(Switch, { checked: Boolean(pushCfg.enabled), onChange: function (v) { props.onSaveConfig({ safePush: { enabled: v } }, '安全推送开关已保存'); } })
            ),
            h('div', { className: 'fc-gov-row' },
              h(Button, { size: 'sm', onClick: function () { testPush('desktop'); } }, '测试桌面通知'),
              h(Button, { size: 'sm', onClick: function () { testPush('telegram'); } }, '测试 Telegram'),
              h(Button, { size: 'sm', onClick: function () { testPush('bark'); } }, '测试 Bark'),
              h(Button, { size: 'sm', onClick: function () { testPush('ntfy'); } }, '测试 ntfy')
            ),
            h('p', { className: 'fc-life-sub' }, '不绑 QQ 也能收到轻声提醒；Telegram/Bark/ntfy 凭据可在「开发者实验室」细配。')
          )
        ),
        h('section', { className: 'fc-life-card' },
          h('div', { className: 'fc-life-card-head' }, h('h3', null, '多鱼缸槽位（彻底防夺舍串魂）'), h('span', { className: 'fc-life-sub' }, '每条鱼拥有独立 SQLite 数据库')),
          h('div', { className: 'fc-chip-grid' }, (slotsState[0].items || []).map(function (s) {
            return h('div', { key: s.id, className: 'fc-desk-obj' }, h('strong', null, s.name + (s.id === slotsState[0].activeId ? '（当前）' : '')), h('span', null, s.id));
          })),
          h('div', { className: 'fc-life-inline-form' },
            h(Input, { value: newSlotIdState[0], onChange: newSlotIdState[1], placeholder: '槽位 ID（如：lake）', width: '160px' }),
            h(Input, { value: newSlotNameState[0], onChange: newSlotNameState[1], placeholder: '新鱼名字（如：阿汐）' }),
            h(Button, { size: 'sm', tone: 'primary', onClick: createSlot }, '新建独立鱼缸')
          )
        )
      );
    }

    function LifeSettingsTab(props) {
      var exporting = React.useState(false);
      var usageState = React.useState(null);
      var baselineState = React.useState(null);
      var checkupState = React.useState(null);
      var capState = React.useState(String(((props.config && props.config.budget) || {}).dailyCapRmb || 0));
      var passState = React.useState('');

      function reload() {
        api('/usage/breakdown').then(function (r) { if (r && r.ok) usageState[1](r.summary); });
        api('/models/checkup/baseline').then(function (r) { if (r && r.ok) baselineState[1](r.baseline); });
      }
      React.useEffect(reload, [props.syncId]);

      function setProfile(profile) {
        props.onSaveConfig({ runtime: { profile: profile } }, '运行档位已切换为 ' + profile.toUpperCase());
      }

      function saveBudget() {
        var v = Math.max(0, Number(capState[0]) || 0);
        props.onSaveConfig({ budget: { dailyCapRmb: v, pauseBackgroundOnCap: true } }, v > 0 ? '每日上限已设为 ¥' + v : '已取消每日硬上限');
      }

      function runCheckup(saveBaseline) {
        api('/models/checkup/run', { method: 'POST', body: { saveBaseline: saveBaseline } }).then(function (r) {
          if (r && r.ok) {
            checkupState[1](r);
            props.toast(saveBaseline ? '已保存性格体检基线' : '已完成前后对比体检', 'ok');
            reload();
          } else {
            props.toast((r && r.error) || '暂时无法运行体检', 'warn');
          }
        });
      }

      function exportFull() {
        if (exporting[0]) return;
        if (!passState[0] || passState[0].length < 4) { props.toast('请先输入至少 4 位备份口令', 'warn'); return; }
        exporting[1](true);
        return api('/backup/full/export', { method: 'POST', body: { passphrase: passState[0] } }).then(function (r) {
          var b = r && r.backup;
          if (!r || !r.ok || !b || b.format !== 'dsh-fish-full-backup' || b.encrypted !== true || !b.ciphertext || !b.tag) {
            props.toast('未收到有效的加密备份，未下载', 'err');
            return;
          }
          var link = document.createElement('a');
          if (!('download' in link)) throw new Error('download');
          var url = URL.createObjectURL(new Blob([JSON.stringify(b)], { type: 'application/json' }));
          try {
            link.href = url;
            link.download = 'fish-full-' + Date.now() + '.json';
            document.body.appendChild(link);
            link.click();
          } finally {
            link.remove();
            setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
          }
          passState[1]('');
          props.toast('已请求下载，请在下载列表确认文件并妥善保管口令', 'ok');
        }).catch(function () {
          props.toast('下载未完成，请检查网络和浏览器下载权限', 'err');
        }).then(function () { exporting[1](false); });
      }

      var curProf = ((props.config && props.config.runtime) || {}).profile || 'core';
      var sum = usageState[0] || { taskBreakdown: [], projectedMonthlyCny: 0, totalCostCny: 0 };

      return h('div', { className: 'fc-life-stack' },
        h('section', { className: 'fc-life-card' },
          h('h3', null, '三档运行模式与月费预估'),
          h('div', { className: 'fc-life-choice-grid' }, [
            { id: 'core', title: 'Core 轻量（~¥5–15/月）', desc: '仅开启对话与可靠记忆，最省心' },
            { id: 'living', title: 'Living 完整陪伴（~¥25–60/月）', desc: '开启自主作息、小追求和日记' },
            { id: 'lab', title: 'Lab 实验全开（~¥80+/月）', desc: '开启深度学习与多模态联动' }
          ].map(function (p) {
            return h('button', {
              key: p.id, type: 'button', className: 'fc-life-choice',
              'data-active': curProf === p.id ? 'true' : 'false',
              onClick: function () { setProfile(p.id); }
            }, h('strong', null, p.title), h('span', null, p.desc));
          })),
          h('div', { className: 'fc-life-inline-form' },
            h(Input, { type: 'number', value: capState[0], onChange: capState[1], placeholder: '每日预算上限（元）', width: '180px' }),
            h(Button, { size: 'sm', tone: 'primary', onClick: saveBudget }, '保存预算上限'),
            h('span', { className: 'fc-life-sub' }, '今日 ¥' + Number(sum.totalCostCny || 0).toFixed(4) + ' · 预估本月 ¥' + Number(sum.projectedMonthlyCny || 0).toFixed(2))
          ),
          (sum.taskBreakdown || []).length > 0 && h('div', { className: 'fc-chip-grid' }, sum.taskBreakdown.map(function (b) {
            return h('div', { key: b.category, className: 'fc-desk-obj' }, h('strong', null, b.category + ' · ' + b.sharePct + '%'), h('span', null, b.calls + ' 次 · ¥' + Number(b.costCny || 0).toFixed(4)));
          }))
        ),
        h('div', { className: 'fc-life-grid-2' },
          h('section', { className: 'fc-life-card' },
            h('h3', null, '一键性格体检（防换模型变了个人）'),
            h('p', { className: 'fc-life-sub' }, baselineState[0] ? ('当前基线：' + baselineState[0].model + ' · ' + fmtTime(baselineState[0].createdAt)) : '尚未保存基线。先存一份，以后换模型就能左右对比漂移分数。'),
            h('div', { className: 'fc-gov-row' },
              h(Button, { size: 'sm', tone: 'primary', onClick: function () { runCheckup(true); } }, '保存当前体检基线'),
              h(Button, { size: 'sm', onClick: function () { runCheckup(false); } }, '跑一次前后对比')
            ),
            checkupState[0] && checkupState[0].comparison && h('div', { className: 'fc-paper-note' },
              h('strong', null, '综合漂移指数：' + checkupState[0].comparison.driftScore + '%'),
              h('p', null, checkupState[0].comparison.leftModel + ' → ' + checkupState[0].comparison.rightModel)
            )
          ),
          h('section', { className: 'fc-life-card' },
            h('h3', null, '一键整鱼加密搬家 & 引导'),
            h('div', { className: 'fc-life-inline-form' },
              h(Input, { type: 'password', value: passState[0], onChange: passState[1], placeholder: '输入加密口令（至少 4 位）' }),
              h(Button, { size: 'sm', tone: 'primary', disabled: exporting[0], onClick: exportFull }, exporting[0] ? '正在打包…' : '导出整库备份')
            ),
            h('div', { className: 'fc-gov-row', style: { marginTop: '10px' } },
              h(Button, { size: 'sm', onClick: function () { if (props.onOpenWizard) props.onOpenWizard(); } }, '重开领养向导'),
              h(Button, { size: 'sm', onClick: function () { if (props.onEnterLab) props.onEnterLab(); } }, '进入开发者实验室')
            )
          )
        )
      );
    }

    // ---- Main Workbench Root ----
    function FishWorkbench(props) {
      var surface = props.surface || 'main';
      var cssText = useCss();
      var gState = React.useState('overview');
      var activeGroup = gState[0];
      var setActiveGroup = gState[1];
      var sState = React.useState('hub');
      var activeSub = sState[0];
      var setActiveSub = sState[1];

      var statusState = React.useState(null);
      var status = statusState[0];
      var setStatus = statusState[1];
      var configState = React.useState(null);
      var config = configState[0];
      var setConfig = configState[1];
      var toastState = React.useState(null);
      var toastObj = toastState[0];
      var setToastObj = toastState[1];
      var expandState = React.useState(false);
      var expandAll = expandState[0];
      var setExpandAll = expandState[1];

      function toast(msg, tone) {
        setToastObj({ id: Date.now(), msg: msg, tone: tone || 'ok' });
      }
      React.useEffect(
        function () {
          if (!toastObj) return;
          var timer = setTimeout(function () {
            setToastObj(null);
          }, 3200);
          return function () {
            clearTimeout(timer);
          };
        },
        [toastObj && toastObj.id]
      );

      var syncState = React.useState(1);
      var qqStatus = useQqStatus(activeSub === 'hub' || activeSub === 'channel' ? activeSub : '', syncState[0]);
      var syncError = React.useState(false);
      var scrollRef = React.useRef(null);
      // 两行导航随宿主字号和容器宽度变化，保存栏紧贴导航，不用猜一个固定高度。
      React.useEffect(function () {
        var pane = scrollRef.current;
        if (activeSub !== 'channel' || !pane) return;
        var header = pane.querySelector('.fc-nav-sticky');
        if (!header) return;
        function measure() {
          pane.style.setProperty('--fc-nav-height', Math.floor(header.getBoundingClientRect().height) + 'px');
        }
        measure();
        if (typeof ResizeObserver !== 'function') return;
        var observer = new ResizeObserver(measure);
        observer.observe(header);
        return function () { observer.disconnect(); };
      }, [activeSub]);
      var syncId = React.useRef(0);
      var studioRef = React.useState('life');
      var studioMode = studioRef[0];
      var setStudioMode = studioRef[1];
      var lifeTabRef = React.useState('fish');
      var lifeTab = lifeTabRef[0];
      var setLifeTab = lifeTabRef[1];
      var showWizardRef = React.useState(false);
      var showWizard = showWizardRef[0];
      var setShowWizard = showWizardRef[1];
      var wizardDismissedRef = React.useRef(false);
      var identityEstablished = React.useRef(false);
      var studioInitializedRef = React.useRef(false);

      function refreshAll() {
        var id = ++syncId.current;
        syncState[1](id);
        Promise.all([api('/status'), api('/config')]).then(function (pair) {
          if (id !== syncId.current) return;
          if (pair[0].ok) setStatus(pair[0]);
          if (pair[1].ok) {
            identityEstablished.current = Boolean(pair[1].identityEstablished);
            setConfig(pair[1].config);
            if (!studioInitializedRef.current && pair[1].config && pair[1].config.ui) {
              studioInitializedRef.current = true;
              if (pair[1].config.ui.mode === 'lab') setStudioMode('lab');
            }
            if (!wizardDismissedRef.current && pair[1].config && pair[1].config.ui && pair[1].config.ui.onboardingCompleted === false) {
              setShowWizard(true);
            }
          }
          syncError[1](!pair[0].ok || !pair[1].ok);
        }).catch(function () { if (id === syncId.current) syncError[1](true); });
      }
      React.useEffect(refreshAll, []);

      function renderLifeBody() {
        var lifeCommon = { status: status, config: config, onRefresh: refreshAll, onSaveConfig: saveConfig, syncId: syncState[0], toast: toast, onGoLife: setLifeTab, onOpenWizard: function () { wizardDismissedRef.current = false; setShowWizard(true); }, onEnterLab: function () { setStudioMode('lab'); } };
        if (lifeTab === 'story') return h(LifeStoryTab, lifeCommon);
        if (lifeTab === 'memory') return h(LifeMemoryTab, lifeCommon);
        if (lifeTab === 'relation') return h(LifeRelationTab, lifeCommon);
        if (lifeTab === 'settings') return h(LifeSettingsTab, lifeCommon);
        return h(LifeFishRoomTab, lifeCommon);
      }

      function saveConfig(patch, okMsg) {
        return api('/config', { method: 'POST', body: patch }).then(function (r) {
          if (r && r.ok) {
            setConfig(r.config);
            toast(okMsg || '配置已保存', 'ok');
            refreshAll();
          } else {
            toast((r && r.error) || '保存失败', 'err');
          }
          return r;
        });
      }

      var curGroup =
        NAV_GROUPS.find(function (g) {
          return g.id === activeGroup;
        }) || NAV_GROUPS[0];

      function scrollPanelTop() {
        if (scrollRef.current) scrollRef.current.scrollTop = 0;
      }

      function selectGroup(gid, subId) {
        setActiveGroup(gid);
        var g = NAV_GROUPS.find(function (x) {
          return x.id === gid;
        });
        if (subId) {
          setActiveSub(subId);
        } else if (g && g.subs && g.subs[0]) {
          setActiveSub(g.subs[0].id);
        }
        scrollPanelTop();
      }

      function renderBody() {
        var common = {
          status: status,
          config: config,
          onRefresh: refreshAll,
          onSaveConfig: saveConfig,
          syncId: syncState[0],
          qqStatus: qqStatus,
          onNavigate: selectGroup,
          toast: toast
        };
        if (activeGroup === 'overview') {
          return activeSub === 'xray' ? h(XrayTab, common) : h(OverviewHubTab, common);
        }
        if (activeGroup === 'memory') {
          if (activeSub === 'people') return h(PeopleRelationsTab, common);
          if (activeSub === 'recall-test') return h(RecallTestTab, common);
          if (activeSub === 'vault') return h(MemoryVaultTab, common);
          if (activeSub === 'persona') return h(PersonaWorldbookTab, common);
          if (activeSub === 'slang') return h(SlangImportTab, common);
          return h(MemoryInspectorTab, common);
        }
        if (activeGroup === 'qq') {
          if (activeSub === 'shield') return h(FishShieldTab, common);
          if (activeSub === 'mentor') return h(MentorSparringTab, common);
          if (activeSub === 'surf') return h(SocialSurfTab, common);
          if (activeSub === 'proactive') return h(ProactiveTab, common);
          return h(QqChannelTab, common);
        }
        if (activeGroup === 'media') {
          return activeSub === 'voice' ? h(VoiceTab, common) : h(ComfyImageTab, common);
        }
        if (activeGroup === 'memewiki') {
          return h(MemeWikiTab, common);
        }
        return h(SystemEngineTab, common);
      }

      var curLifeItem = LIFE_NAV.find(function (x) { return x.id === lifeTab; }) || LIFE_NAV[0];
      var personaName = (config && config.persona && config.persona.name) || '小鱼';
      var ready = status && status.gate && status.gate.phase === 'ready';
      var qqState = (qqStatus.data && qqStatus.data.groupReply) || (status && status.qq && status.qq.groupReply);
      var hasAlert = qqStatus.failed || (qqState && ['paused', 'circuit_breaker_tripped', 'no_allowed_group', 'offline'].includes(qqState.reason));
      var isLife = studioMode === 'life';
      return h('div', { className: 'fc-page-shell', 'data-fc-surface': surface, 'data-fc-css': cssText ? '1' : '0', 'data-fc-mode': studioMode },
        cssText ? h('style', { 'data-plugin': 'dsh-fish-core', 'data-path': 'lib/panel.css', id: STYLE_ID }, cssText) : null,
        h('aside', { className: 'fc-rail' },
          h('div', { className: 'fc-brand' },
            h('span', { className: 'fc-brand-badge' }, h(FishPanelIcon, { size: 25 })),
            h('div', { className: 'fc-brand-copy' }, h('strong', null, personaName), h('small', null, isLife ? '小鱼的房间' : 'DEV LAB'))
          ),
          isLife
            ? h('nav', { className: 'fc-group-row', 'aria-label': '鱼缸生活导航' }, LIFE_NAV.map(function (item) {
                return h('button', { key: item.id, type: 'button', className: 'fc-group-tab',
                  'data-active': item.id === lifeTab ? 'true' : 'false', 'aria-current': item.id === lifeTab ? 'page' : undefined,
                  onClick: function () { setLifeTab(item.id); scrollPanelTop(); }
                }, h('span', null, item.label));
              }))
            : h('nav', { className: 'fc-group-row', 'aria-label': '主功能分组' }, NAV_GROUPS.map(function (g) {
                return h('button', { key: g.id, type: 'button', className: 'fc-group-tab',
                  'data-active': g.id === activeGroup ? 'true' : 'false', 'aria-current': g.id === activeGroup ? 'page' : undefined,
                  onClick: function () { selectGroup(g.id); }
                }, icon(g.id, 19), h('span', null, g.label), g.id === 'qq' && hasAlert && h(Dot, { tone: 'warn' }));
              })),
          h('div', { className: 'fc-rail-foot' }, h(State, { tone: syncError[0] ? 'err' : ready ? 'ok' : 'warn',
            label: syncError[0] ? '同步失败' : ready ? 'DSH 已就绪' : '等待宿主' }))
        ),
        h('div', { className: 'fc-page-scroll', ref: scrollRef },
          h('div', { className: 'fc', 'data-fc-surface': surface },
            h('header', { className: 'fc-nav-sticky' },
              h('div', { className: 'fc-nav-top' },
                h('h1', { className: 'fc-page-title' }, isLife ? curLifeItem.title : curGroup.label),
                h('div', { className: 'fc-nav-actions' },
                  isLife
                    ? h(Button, { size: 'sm', onClick: function () { setStudioMode('lab'); } }, '开发者实验室')
                    : h(Button, { size: 'sm', tone: 'primary', onClick: function () { setStudioMode('life'); } }, '回到鱼缸'),
                  !isLife && h(Button, { size: 'sm', pressed: expandAll, onClick: function () { setExpandAll(!expandAll); } },
                    icon('expand', 15), expandAll ? '精简收起' : '展开高级'),
                  h(Button, { size: 'sm', onClick: refreshAll, label: '同步状态', title: '同步状态' }, icon('refresh', 15), '同步')
                )
              ),
              !isLife && curGroup.subs.length > 1 && h('nav', { className: 'fc-subnav-row', 'aria-label': '二级功能页' }, curGroup.subs.map(function (sub) {
                return h('button', { key: sub.id, type: 'button', className: 'fc-sub-tab',
                  'data-active': sub.id === activeSub ? 'true' : 'false', 'aria-current': sub.id === activeSub ? 'page' : undefined,
                  onClick: function () { setActiveSub(sub.id); scrollPanelTop(); }
                }, sub.label);
              }))
            ),
            syncError[0] && h('div', { className: 'fc-banner', role: 'alert' }, icon('alert'), '状态未能同步。请检查宿主连接后重试。',
              h(Button, { size: 'sm', onClick: refreshAll }, '重试')),
            isLife
              ? renderLifeBody()
              : (ExpandAllContext ? h(ExpandAllContext.Provider, { value: expandAll }, renderBody()) : renderBody()),
            showWizard && h(OnboardingWizardModal, { config: config, identityEstablished: identityEstablished.current, toast: toast, onClose: function () { wizardDismissedRef.current = true; setShowWizard(false); }, onDone: function () { wizardDismissedRef.current = true; setShowWizard(false); refreshAll(); } }),
            toastObj && h('div', { className: 'fc-toast', role: 'status', 'data-tone': toastObj.tone },
              h(Dot, { tone: toastObj.tone === 'err' ? 'err' : toastObj.tone === 'warn' ? 'warn' : 'ok' }), h('span', null, toastObj.msg))
          )
        )
      );
    }

    function RootWrapper(props) {
      return h(ErrorBoundary, null, h(FishWorkbench, props));
    }

    function SettingsSection() {
      return h(RootWrapper, { surface: 'settings' });
    }

    function MainPage() {
      return h(RootWrapper, { surface: 'main' });
    }

    function FishPanelIcon(props) {
      var size = (props && props.size) || 16;
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.8,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true
        },
        h('path', { d: 'M3 12c3-5 9-7 14-3l4-3v12l-4-3c-5 4-11 2-14-3Z M14 11h.01 M7 12h.01' })
      );
    }

    function apply(ctx) {
      ctx.effect(function () {
        return ctx.slots.inject('settings.section', function () {
          return ctx.slots.register(
            {
              name: 'settings.section',
              id: 'fish-core',
              order: 60,
              label: function () {
                return '小鱼 · 伴侣中枢';
              }
            },
            SettingsSection
          );
        });
      }, 'dsh-fish-core: panel');

      ctx.effect(function () {
        return ctx.slots.inject('main', function () {
          var main = ctx.slots.register({ name: 'main', key: 'dsh-fish-core' }, MainPage);
          var sidebar = ctx.slots.inject('sidebar.panellist', function () {
            return ctx.slots.register(
              {
                name: 'sidebar.panellist',
                id: 'dsh-fish-core',
                order: 2,
                label: function () {
                  return '小鱼';
                }
              },
              FishPanelIcon
            );
          });
          function clearSelection() {
            try {
              var layout = typeof ctx.get === 'function' ? ctx.get('layout') : null;
              if (
                layout &&
                layout.panelInfo &&
                typeof layout.panelInfo.getSnapshot === 'function' &&
                layout.panelInfo.getSnapshot().activePanelId === 'dsh-fish-core'
              ) {
                layout.selectPanel(null);
              }
            } catch (_e) {}
          }
          // 仍按原顺序交给宿主的 effect 迭代器，卸载时先取消当前面板选中态。
          return [main, sidebar, clearSelection][Symbol.iterator]();
        });
      }, 'dsh-fish-core: main panel');
    }

    var exportsObj = {
      name: 'dsh-fish-core',
      inject: ['slots'],
      apply: apply,
      __test: { NAV_GROUPS: NAV_GROUPS, SettingsSection: SettingsSection, MainPage: MainPage }
    };
    if (exports && typeof exports === 'object') {
      exports.name = exportsObj.name;
      exports.inject = exportsObj.inject;
      exports.apply = exportsObj.apply;
      exports.__test = exportsObj.__test;
    }
    if (module && typeof module === 'object') {
      module.exports = exportsObj;
      return module.exports;
    }
    return exportsObj;
  }

  if (typeof window !== 'undefined' && window.__ModuleLoader__ && typeof window.__ModuleLoader__.load === 'function') {
    window.__ModuleLoader__.load({
      id: 'dsh-fish-core',
      factory: loadModule
    });
  }
})();
