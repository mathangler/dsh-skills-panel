/**
 * dsh-skills-panel — browser half.
 *
 * NOT an ES module. A DSH client bundle is a classic script registering one
 * lazy-CJS factory on the page-global facade:
 *   window.__ModuleLoader__.load({ id, factory: (require) => exports })
 * `id` must equal the package name. `require` resolves only against the platform
 * module table, this row's `dsh.client.external` suppliers, and other registered
 * bundles — which is why the panel markup is inlined here rather than imported
 * from a sibling module.
 *
 * The host half is reached over the generic Connection RPC channel: every call
 * answers with a `{ok:true,value}` / `{ok:false,error}` envelope.
 *
 * @module dsh-skills-panel/client
 */
window.__ModuleLoader__.load({
  id: 'dsh-skills-panel',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;

    /**
     * The shipped DSH UI primitives, when this DSH build carries them.
     *
     * `@deepseek-ai/dsh-client-ui-primitives/client` is part of DSH's implicit
     * shared-module baseline (its `immediately` row answers it for every client
     * bundle), so it needs no `dsh.client.external` entry and no npm dependency.
     * An older host without the module — or a loader whose require rejects it —
     * must not take the plugin down with it: the require sits behind a guard and
     * every primitive has a local fallback below.
     */
    const UI = (function () {
      try {
        if (typeof require !== 'function') return {};
        const mod = require('@deepseek-ai/dsh-client-ui-primitives/client');
        if (mod !== null && (typeof mod === 'object' || typeof mod === 'function')) return mod;
      } catch (e) { /* fall through to the local components */ }
      return {};
    })();

    /** One usable primitive component from the official bundle, or null. */
    function uiComponent(name) {
      try {
        const value = UI[name];
        if (value === null || value === undefined) return null;
        const type = typeof value;
        return type === 'function' || type === 'object' ? value : null;
      } catch (e) { return null; }
    }

    // ── local fallbacks for builds without the shared primitives ────────────
    //
    // Each mirrors the official component's props, DOM contract and token CSS
    // (Button.module.css, Input.module.css, Tag.module.css, Switch.module.css,
    // Checkbox.module.css, SegmentedControl.module.css), so call sites never
    // branch on which implementation is mounted.

    function FallbackButton(props) {
      const rest = Object.assign({}, props);
      delete rest.variant; delete rest.size; delete rest.icon;
      delete rest.className; delete rest.children;
      const variant = props.variant === 'primary' || props.variant === 'outline' || props.variant === 'toolbar'
        ? props.variant : 'ghost';
      const size = props.size === 'md' ? 'md' : 'sm';
      const cls = 'dshsk-btn dshsk-btn-' + variant + ' dshsk-btn-' + size
        + (props.className ? ' ' + props.className : '');
      return h('button', Object.assign({ type: 'button' }, rest, { className: cls }),
        props.icon != null ? h('span', { className: 'dshsk-btn-icon' }, props.icon) : null,
        props.children);
    }

    function FallbackInput(props) {
      const rest = Object.assign({}, props);
      delete rest.className; delete rest.icon;
      return h('input', Object.assign({ type: 'text' }, rest, {
        className: 'dshsk-in' + (props.className ? ' ' + props.className : ''),
      }));
    }

    function FallbackSwitch(props) {
      return h('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': props.checked ? 'true' : 'false',
        'aria-label': props.label,
        title: props.title === undefined ? props.label : props.title,
        disabled: props.disabled === true,
        className: props.className === undefined ? 'dshsk-switch' : 'dshsk-switch ' + props.className,
        onClick: function () { props.onChange(!props.checked); },
      }, h('span', { className: 'dshsk-thumb' }));
    }

    function FallbackTag(props) {
      return h('span', {
        className: 'dshsk-tag' + (props.className ? ' ' + props.className : ''),
        'data-tone': props.tone || 'outline',
      }, props.children);
    }

    function FallbackCheckbox(props) {
      return h('label', {
        className: 'dshsk-check' + (props.className ? ' ' + props.className : ''),
        title: props.title,
      },
        h('span', { className: 'dshsk-checkctl' },
          h('input', {
            type: 'checkbox', checked: props.checked,
            disabled: props.disabled === true,
            onChange: function (e) { props.onChange(e.target.checked); },
          }),
          h('span', { className: 'dshsk-checkmark', 'aria-hidden': 'true' }, '\u2713')),
        h('span', null, props.label));
    }

    function FallbackSegmented(props) {
      const options = Array.isArray(props.options) ? props.options : [];
      const selectedIndex = options.findIndex(function (o) { return o.value === props.value; });
      const baseId = String(props.id);
      const onKeyDown = function (event) {
        let next;
        if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (selectedIndex + options.length - 1) % options.length;
        else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (selectedIndex + 1) % options.length;
        else if (event.key === 'Home') next = 0;
        else if (event.key === 'End') next = options.length - 1;
        else return;
        event.preventDefault();
        const target = options[next];
        if (target === undefined || target.disabled === true || props.disabled === true) return;
        const parent = event.currentTarget && event.currentTarget.parentElement;
        if (parent) {
          const tabs = parent.querySelectorAll('[role="tab"]');
          if (tabs[next]) tabs[next].focus();
        }
        if (target.value !== props.value) props.onChange(target.value);
      };
      const style = {
        '--dshsk-segment-count': String(options.length),
        '--dshsk-segment-index': String(selectedIndex),
      };
      return h('div', {
        role: 'tablist', 'aria-label': props.label,
        className: 'dshsk-seg' + (props.className ? ' ' + props.className : ''),
        style: style,
      },
        h('span', { 'aria-hidden': 'true', className: 'dshsk-seg-indicator' }),
        options.map(function (o) {
          const active = o.value === props.value;
          return h('button', {
            key: o.value, id: baseId + '-' + o.value, type: 'button', role: 'tab',
            'aria-selected': active ? 'true' : 'false',
            'aria-controls': baseId + '-' + o.value + '-panel',
            tabIndex: active ? 0 : -1,
            disabled: props.disabled === true || o.disabled === true,
            title: o.title,
            className: 'dshsk-segbtn',
            onClick: function () { if (!active) props.onChange(o.value); },
            onKeyDown: onKeyDown,
          }, o.label);
        }));
    }

    /**
     * Local Tooltip fallback for hosts without the shared primitives: a title
     * on a small inline wrapper keeps the label readable and the child's own
     * layout unharmed.
     */
    function FallbackTooltip(props) {
      const label = typeof props.label === 'function' ? props.label() : props.label;
      return h('span', {
        className: 'dshsk-tipwrap',
        title: label === undefined || label === null ? '' : String(label),
      }, props.children);
    }

    /**
     * Local Menu fallback for hosts without the shared primitives. Mirrors the
     * subset the panel uses: controlled open state, a trigger anchor, single
     * selection, and the same outside-click/Escape dismissal as before.
     */
    function FallbackMenu(props) {
      const items = Array.isArray(props.items) ? props.items : [];
      return h('span', {
        className: props.className || 'dshsk-dd',
        tabIndex: -1,
        onBlur: function (e) {
          const rt = e.relatedTarget;
          if (rt === null || rt === undefined || !e.currentTarget.contains(rt)) props.onClose();
        },
        onKeyDown: function (e) { if (e.key === 'Escape') props.onClose(); },
      },
        props.anchor,
        props.open ? h('span', { className: 'dshsk-ddmenu', role: 'menu' },
          items.map(function (item) {
            const on = item.id === props.selectedId;
            return h('button', {
              key: item.id, type: 'button', role: 'menuitem', 'aria-checked': on ? 'true' : 'false',
              className: on ? 'dshsk-dditem dshsk-dditem-on' : 'dshsk-dditem',
              disabled: item.disabled === true,
              onClick: function () {
                if (typeof props.onSelect === 'function') props.onSelect(item.id);
                props.onClose();
              },
            }, item.label);
          })) : null);
    }

    const ButtonC = uiComponent('Button') || FallbackButton;
    const InputC = uiComponent('Input') || FallbackInput;
    const SwitchC = uiComponent('Switch') || FallbackSwitch;
    const TagC = uiComponent('Tag') || FallbackTag;
    const CheckboxC = uiComponent('Checkbox') || FallbackCheckbox;
    const SegmentedC = uiComponent('SegmentedControl') || FallbackSegmented;
    const TooltipC = uiComponent('Tooltip') || FallbackTooltip;
    const MenuC = uiComponent('Menu') || FallbackMenu;
    const SearchFieldC = uiComponent('SearchField') || null;

    /**
     * Put the official Tooltip on a small DOM anchor so it only has to clone a
     * plain element, even when the child is a local fallback component. An
     * empty label means no tooltip and no extra wrapper.
     */
    function tip(key, label, child) {
      const text = typeof label === 'function' ? label() : label;
      if (text === undefined || text === null || String(text) === '') return child;
      return h(TooltipC, {
        key: key, label: String(text), side: 'bottom', portal: true,
      }, h('span', { className: 'dshsk-tipanchor' }, child));
    }

    /**
     * A search or filter box. The official SearchField brings the magnifier
     * and a clear button; a host without it keeps the local Input. The two
     * differ in what onChange reports (value vs. event), so callers only ever
     * pass a plain string callback.
     */
    function SearchBox(props) {
      const value = props.value === undefined || props.value === null ? '' : String(props.value);
      const common = {
        className: props.className || 'dshsk-input',
        placeholder: props.placeholder,
        'aria-label': props['aria-label'],
      };
      if (SearchFieldC !== null) {
        const extra = Object.assign({}, common, {
          value: value,
          onChange: function (next) { props.onChange(String(next)); },
        });
        if (typeof props.onKeyDown === 'function') extra.onKeyDown = props.onKeyDown;
        if (props.disabled === true) extra.disabled = true;
        if (props.clearLabel !== undefined) extra.clearLabel = props.clearLabel;
        if (typeof props.onClear === 'function') extra.onClear = props.onClear;
        else extra.onClear = function () { props.onChange(''); };
        return h(SearchFieldC, extra);
      }
      // No exported SearchField in this host's primitives (0.4.1-alpha.1
      // ships the component internally but does not export it): keep the
      // official Input and add the clear control the SearchField would bring.
      const label = props.clearLabel === undefined ? 'Clear' : String(props.clearLabel);
      return h('span', { className: 'dshsk-search' },
        h(InputC, Object.assign({}, common, {
          className: (common.className + ' dshsk-searchinput').trim(),
          value: props.value,
          onChange: function (e) { props.onChange(e.target.value); },
          onKeyDown: props.onKeyDown,
          disabled: props.disabled === true,
        })),
        value === ''
          ? null
          : h('button', {
              type: 'button', className: 'dshsk-searchclear', 'aria-label': label, title: label,
              onClick: function (e) {
                props.onChange('');
                const host = e && e.currentTarget && e.currentTarget.parentElement;
                const el = host && typeof host.querySelector === 'function' ? host.querySelector('input') : null;
                if (el && typeof el.focus === 'function') el.focus();
              },
            }, '\u00D7'));
    }

    /**
     * One read-only tag. The official Tag takes only tone/className/children, so
     * a tooltip (the old `title`) rides on a wrapping span instead of being
     * dropped.
     */
    function tagEl(key, tone, children, title) {
      if (title === undefined || title === null || title === '') {
        return h(TagC, { key: key, tone: tone || 'outline' }, children);
      }
      return tip(key, title,
        h('span', { className: 'dshsk-tagwrap' }, h(TagC, { tone: tone || 'outline' }, children)));
    }

    /** RPC channel owned by the host half; must match lib/index.js. */
    const CHANNEL = '/skills-panel';

    /** Locale namespace for this panel's dictionary. */
    const NS = 'dsh-skills-panel';

    /**
     * This section's id in the settings registry.
     *
     * One value, used twice: the section owns the page, and
     * `settings.section.icon` addresses its navigation glyph by this exact id —
     * the shell matches the two and ignores an icon registered for anything
     * else.
     */
    const SECTION_ID = 'skills';

    /** Delay before the once-per-page-load update check, to stay off the first paint. */
    const IDLE_MS = 10000;

    /**
     * The settings navigation glyph for this section.
     *
     * The shell asks every `settings.section` id for an icon through the
     * `settings.section.icon` slot, keyed by the section id, and keeps its own
     * glyph when nothing answers — an unregistered third-party section gets the
     * settings gear. Registering the slot is how a section draws its own.
     *
     * Drawn on the same 16-unit grid, in the same outline language (round caps
     * and joins, no fill) and at the same optical weight as the shipped glyphs,
     * with `currentColor` throughout so the row's normal, hover and selected
     * colours apply without a second rule.
     *
     * @param props.size - requested square edge in pixels, supplied by the row.
     * @returns the cap as an inline SVG.
     */
    function SectionIcon(props) {
      const size = typeof props.size === 'number' && props.size > 0 ? props.size : 16;
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.35,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': 'true',
          focusable: 'false',
        },
        // The board: a flat rhombus, the shape that reads as a cap even at 16px.
        h('path', { key: 'board', d: 'M1.2 6.3 8 2.8l6.8 3.5-6.8 3.5z' }),
        // The body beneath it, stopping where the board meets it.
        h('path', { key: 'body', d: 'M3.9 8.15v2.85c0 1.3 1.85 2.25 4.1 2.25s4.1-.95 4.1-2.25V8.15' }),
        // The tassel, hung off the board's right corner.
        h('path', { key: 'cord', d: 'M14.8 6.3v3.9' }),
      );
    }

    const CSS = [
        // The main-area page: full height inside the shell's main panel, with
        // the same content as the settings section under a page title. The
        // column is centred and capped like the other main pages (960px of
        // content plus their clamp(24px, 4vw, 48px) side gutter), and the list
        // inside it fills the rest of the column so its own scrollbar reaches
        // the bottom instead of stopping short under a footer line.
        '.dshsk-page{display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden;align-items:center}',
        '.dshsk-pagehead{flex:none;box-sizing:border-box;width:100%;max-width:calc(960px + 2 * clamp(24px, 4vw, 48px));margin:0 auto;padding:18px clamp(24px, 4vw, 48px) 10px}',
        // The official page-title scale (PluginManagerPage .pageTitle): 20/28, 500.
        '.dshsk-pagetitle{margin:0;font-size:20px;line-height:28px;font-weight:500;color:var(--dsw-alias-label-primary)}',
        '.dshsk-pagebody{flex:1;min-height:0;display:flex;flex-direction:column;box-sizing:border-box;width:100%;max-width:calc(960px + 2 * clamp(24px, 4vw, 48px));margin:0 auto;padding:0 clamp(24px, 4vw, 48px)}',
        '.dshsk-pagebody>.dshsk-wrap{flex:1;min-height:0;padding:0 0 12px}',
        // The head band paints `bg-layer-2` so it can sit over the settings
        // dialog's scrolling list while staying opaque. In the main area that
        // token is the lighter "raised surface" colour, so on a dark page it
        // showed as a grey-white block. Nothing scrolls under the head there
        // (the list has its own scroll region), so it needs no paint at all.
        '.dshsk-pagebody .dshsk-head{flex:none;background:transparent}',
        '.dshsk-pagebody .dshsk-body{flex:1;min-height:0}',
        '.dshsk-pagebody .dshsk-list{flex:1;min-height:0;max-height:none}',
        '.dshsk-wrap{display:flex;flex-direction:column;gap:0;padding:0 0 16px;font-size:13px;color:var(--dsw-alias-label-primary)}',
      '.dshsk-head{position:sticky;top:0;z-index:6;display:flex;flex-direction:column;gap:12px;padding:1px 0 8px;background:var(--dsw-alias-bg-layer-2)}',
      '.dshsk-body{display:flex;flex-direction:column;min-height:0}',
      '.dshsk-dot{flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-success-primary)}',
      '.dshsk-bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center}',
      // Under the controls, so arming a removal cannot move them.
      '.dshsk-hintrow{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:-2px 0 4px;font-size:12px}',
      // Page-level tabs keep their underline structure but use the official
      // workspace-tab metrics: 36px line, 15px/22px labels, 22px gap, weight 500
      // when selected, and a 2px label-primary underline on the l2 hairline.
      '.dshsk-tabs{display:flex;align-items:flex-end;gap:22px;margin-top:2px;border-bottom:.5px solid var(--dsw-alias-border-l2)}',
      '.dshsk-tab{position:relative;display:inline-flex;align-items:center;height:36px;margin:0;padding:0 1px 8px;font:inherit;font-size:15px;font-weight:400;line-height:22px;color:var(--dsw-alias-label-tertiary);background:transparent;border:0;cursor:pointer;transition:color 180ms ease}',
      '.dshsk-tab:hover{color:var(--dsw-alias-label-primary)}',
      '.dshsk-tab:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.dshsk-tab-on{color:var(--dsw-alias-label-primary);font-weight:500}',
      '.dshsk-tab-on:after{content:"";position:absolute;left:0;right:0;bottom:-1px;height:2px;background:var(--dsw-alias-label-primary)}',
      // Layout helper shared by the official Input wrapper and the fallback input.
      '.dshsk-input{flex:1 1 auto;min-width:170px}',
      // The local search box: the official Input with a clear control laid
      // over its right edge. The outer span carries the flex sizing so the
      // clear button stays inside the field's outline.
      '.dshsk-search{position:relative;display:inline-flex;align-items:center;flex:1 1 auto;min-width:170px;max-width:100%}',
      '.dshsk-search>.dshsk-searchinput{flex:1 1 auto;min-width:0;padding-right:30px}',
      '.dshsk-searchclear{position:absolute;right:4px;top:50%;transform:translateY(-50%);display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:var(--dsw-radius-sm,6px);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:16px;line-height:1;cursor:pointer}',
      '.dshsk-searchclear:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dshsk-searchclear:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}',
      // Local Input fallback mirrors Input.module.css (32px, radius 12,
      // l4 hairline, bg-layer-1, focus-within border in state-business-primary).
      '.dshsk-in{box-sizing:border-box;height:32px;padding:0 8px;font:inherit;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);transition:border-color .16s}',
      '.dshsk-in::placeholder{color:var(--dsw-alias-label-tertiary)}',
      '.dshsk-in:focus-visible{outline:none;border-color:var(--dsw-alias-state-business-primary)}',
      // Local Button fallback mirrors Button.module.css: ghost/primary/outline/
      // toolbar, md 36px with 12px corners, sm 28px with 8px corners. The primary
      // hover has its own rule so the generic ghost hover cannot overwrite it.
      '.dshsk-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:36px;padding:0 14px;font:inherit;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);background:transparent;border:none;border-radius:var(--dsw-radius-md);cursor:pointer}',
      '.dshsk-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.dshsk-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active)}',
      '.dshsk-btn:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.dshsk-btn:disabled{cursor:not-allowed;opacity:.4}',
      '.dshsk-btn-sm{height:28px;padding:0 10px;font-size:12px;line-height:18px;border-radius:var(--dsw-radius-sm)}',
      '.dshsk-btn-md{height:36px}',
      '.dshsk-btn-primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}',
      '.dshsk-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}',
      '.dshsk-btn-outline{border:.5px solid transparent;background:transparent;box-shadow:inset 0 0 0 var(--dsh-hairline-width,.5px) var(--dsh-button-outline-color,var(--dsw-alias-border-l3))}',
      '.dshsk-btn-outline:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.dshsk-btn-toolbar{background:var(--dsw-alias-button-tool-bar-fill)}',
      '.dshsk-btn-toolbar:hover:not(:disabled){background:var(--dsw-alias-button-tool-bar-hover)}',
      // Destructive actions keep error semantics over any official variant.
      '.dshsk-action-danger.dshsk-action-danger{color:var(--dsw-alias-state-error-primary)}',
      '.dshsk-action-danger.dshsk-action-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger)}',
      // Local SegmentedControl fallback: the official track, pill indicator and
      // 28px row metrics, never the old brand-coloured capsule.
      '.dshsk-seg{--dshsk-seg-inset:4px;position:relative;display:inline-grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:2px;padding:var(--dshsk-seg-inset);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-interactive-bg-hover)}',
      '.dshsk-seg-indicator{position:absolute;top:var(--dshsk-seg-inset);left:var(--dshsk-seg-inset);width:calc((100% - 2 * var(--dshsk-seg-inset) - 2px * (var(--dshsk-segment-count,1) - 1)) / var(--dshsk-segment-count,1));height:calc(100% - 2 * var(--dshsk-seg-inset));border:0;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-layer-1);box-shadow:var(--dsw-elevation-soft);transform:translateX(calc(var(--dshsk-segment-index,0) * (100% + 2px)));transition:transform 160ms ease;pointer-events:none}',
      '.dshsk-segbtn{position:relative;z-index:1;box-sizing:border-box;height:28px;padding:0 16px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:13px;line-height:20px;font-weight:500;white-space:nowrap;cursor:pointer;transition:color 120ms ease}',
      '.dshsk-segbtn[aria-selected="true"]{color:var(--dsw-alias-label-primary)}',
      '.dshsk-segbtn:hover:not(:disabled){color:var(--dsw-alias-label-primary)}',
      '.dshsk-segbtn:disabled{cursor:default;opacity:.4}',
      '.dshsk-segbtn:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:-2px}',
      '.dshsk-dd{position:relative;display:inline-flex;max-width:100%}',
      // Tooltip anchors stay inline so wrapping a button or a Tag never
      // changes the row's flex layout, whichever Tooltip implementation runs.
      '.dshsk-tipwrap,.dshsk-tipanchor{display:inline-flex;align-items:center;max-width:100%;min-width:0}',
      // Trigger is the shared outline Button; this class carries only layout.
      '.dshsk-ddtoggle{max-width:100%;gap:12px;white-space:nowrap}',
      '.dshsk-ddlabel{overflow:hidden;text-overflow:ellipsis;max-width:240px}',
      '.dshsk-ddcaret{flex:none;font-size:10px;color:var(--dsw-alias-label-tertiary)}',
      // The official Menu owns the card and rows; these only let a label and
      // its path stack inside that row like the old local menu did.
      '.dshsk-dditemlabel{display:flex;flex-direction:column;gap:2px;min-width:0;text-align:left}',
      '.dshsk-ddname{min-width:0;overflow:hidden;text-overflow:ellipsis}',
      // Card and rows take the shared MenuSurface/Menu tokens: translucent
      // material through --dsw-menu-surface-fill, radius 16, elevation-prominent,
      // 4px padding, 34px rows at 13/20 with radius 12.
      '.dshsk-ddmenu{position:absolute;top:calc(100% + 4px);left:0;z-index:30;display:flex;flex-direction:column;gap:0;min-width:240px;max-width:340px;max-height:280px;overflow:auto;padding:4px;background:var(--dsw-menu-surface-fill,var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-2)));border:0;border-radius:var(--dsw-radius-lg);box-shadow:var(--dsw-elevation-prominent,0 8px 24px rgba(0,0,0,.22));backdrop-filter:var(--dsw-menu-backdrop-filter,none)}',
      '.dshsk-dditem{display:flex;flex-direction:column;align-items:flex-start;gap:2px;width:100%;min-height:34px;padding:6px 8px;font:inherit;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);background:transparent;border:none;border-radius:var(--dsw-radius-md);text-align:left;cursor:pointer}',
      '.dshsk-dditem:hover{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dshsk-dditem:focus-visible{background:var(--dsw-alias-interactive-bg-hover);outline:none}',
      '.dshsk-dditem-on{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dshsk-ddsub{font-size:11px;line-height:17px;color:var(--dsw-alias-label-tertiary);word-break:break-all}',
      '.dshsk-status{min-height:18px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);word-break:break-all}',
      '.dshsk-status-err{color:var(--dsw-alias-state-error-primary)}',
      '.dshsk-row{display:flex;flex-direction:column;gap:8px;padding:14px 0;border-bottom:.5px solid var(--dsw-alias-border-l2)}',
      '.dshsk-row:last-child{border-bottom:none}',
      '.dshsk-rowmain{display:flex;align-items:flex-start;gap:12px}',
      '.dshsk-rowtext{display:flex;flex-direction:column;gap:4px;flex:1;min-width:0}',
      '.dshsk-ctl{display:flex;align-items:center;gap:8px;flex:none}',
      '.dshsk-ctllabel{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);white-space:nowrap}',
      // Local Switch fallback for a host without the shared primitives. These
      // are the official Switch.module.css values, including the corner-shape
      // opt-out that keeps the capsule round under the global superellipse, and
      // the track/thumb colours keyed off aria-checked. Modern DSH renders the
      // official Switch instead; the fallback only has to look identical.
      '.dshsk-switch{box-sizing:border-box;position:relative;flex:0 0 auto;width:36px;height:20px;padding:2px;border:0;border-radius:999px;corner-shape:round;background:var(--dsw-alias-border-l3);cursor:pointer}',
      '.dshsk-switch[aria-checked="true"]{background:var(--dsw-alias-brand-primary)}',
      '.dshsk-switch:disabled{cursor:default;opacity:.5}',
      '.dshsk-switch:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.dshsk-thumb{display:block;width:16px;height:16px;border-radius:50%;corner-shape:round;background:var(--dsw-alias-label-primary-foreground);transition:transform 120ms ease}',
      '.dshsk-switch[aria-checked="false"] .dshsk-thumb{background:var(--dsw-alias-switch-thumb)}',
      '.dshsk-switch[aria-checked="true"] .dshsk-thumb{transform:translateX(16px)}',
      '.dshsk-detail{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1)}',
      '.dshsk-top{display:flex;gap:8px;align-items:center;flex-wrap:wrap}',
      '.dshsk-name{font-size:14px;font-weight:500;line-height:22px;color:var(--dsw-alias-label-primary)}',
      '.dshsk-desc{font-size:13px;line-height:1.5;color:var(--dsw-alias-label-secondary)}',
      // Local Tag fallback mirrors Tag.module.css: a 11/17 capsule with tone
      // palettes. The official Tag is used whenever the shared bundle exists.
      '.dshsk-tagwrap{display:inline-flex;align-items:center;min-width:0;max-width:100%}',
      '.dshsk-tag{display:inline-flex;align-items:center;border-radius:999px;corner-shape:round;padding:1px 8px;font-size:11px;line-height:17px;font-weight:500;white-space:nowrap}',
      '.dshsk-tag[data-tone="outline"]{border:.5px solid var(--dsw-alias-border-l4);color:var(--dsw-alias-label-tertiary)}',
      '.dshsk-tag[data-tone="solid"]{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3)}',
      '.dshsk-tag[data-tone="neutral"]{background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary)}',
      '.dshsk-tag[data-tone="quiet"]{color:var(--dsw-alias-label-tertiary)}',
      '.dshsk-tag[data-tone="success"]{background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent);color:var(--dsw-alias-state-success-primary)}',
      '.dshsk-tag[data-tone="info"]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary) 10%,transparent);color:var(--dsw-alias-state-business-primary)}',
      '.dshsk-tag[data-tone="warning"]{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 12%,transparent);color:var(--dsw-alias-state-warn-primary)}',
      '.dshsk-tag[data-tone="danger"]{background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 10%,transparent);color:var(--dsw-alias-state-error-primary)}',
      // Local Checkbox fallback mirrors Checkbox.module.css; the GitHub
      // candidate picker uses the official Checkbox under a single-select rule.
      '.dshsk-check{display:inline-flex;align-items:center;gap:8px;font-size:14px;line-height:20px;color:var(--dsw-alias-label-primary);cursor:pointer}',
      '.dshsk-checkctl{position:relative;display:inline-flex;flex:none}',
      '.dshsk-check input{appearance:none;box-sizing:border-box;flex:0 0 auto;width:16px;height:16px;margin:0;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-xs);background:var(--dsw-alias-bg-layer-1);cursor:inherit}',
      '.dshsk-check input:checked{border-color:var(--dsw-alias-button-primary-fill);background:var(--dsw-alias-button-primary-fill)}',
      '.dshsk-checkmark{position:absolute;inset:0;margin:auto;display:flex;align-items:center;justify-content:center;width:12px;height:12px;font-size:11px;line-height:1;visibility:hidden;pointer-events:none;color:var(--dsw-alias-label-primary-foreground)}',
      '.dshsk-check input:checked+.dshsk-checkmark{visibility:visible}',
      '.dshsk-check input:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}',
      '.dshsk-check:has(input:disabled){cursor:default;opacity:.5}',
      '.dshsk-choice{font-weight:500}',
      '.dshsk-warn{color:var(--dsw-alias-state-warn-label)}',
      '.dshsk-err{color:var(--dsw-alias-state-error-primary)}',
      '.dshsk-pre{background:var(--dsw-alias-bg-layer-1);border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-sm);max-height:300px;overflow:auto;padding:10px 12px;white-space:pre-wrap;word-break:break-word;font-family:var(--ds-font-family-code,ui-monospace,SFMono-Regular,Menlo,monospace);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);margin:0}',
      '.dshsk-muted{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;word-break:break-all}',
      '.dshsk-sec{font-size:14px;font-weight:500;line-height:22px;color:var(--dsw-alias-label-primary)}',
      // "Install from a GitHub repository": the same bars, rows and tags as the
      // other tabs — no separate card, and candidates ride the shared list.
      '.dshsk-gh{display:flex;flex-direction:column;gap:10px}',
      '.dshsk-ghmeta{display:flex;flex-wrap:wrap;gap:8px;align-items:center}',
      '.dshsk-list{display:flex;flex-direction:column;max-height:max(220px, calc(100vh - 400px));overflow:auto;padding-right:2px}',
      '.dshsk-dest{display:flex;flex-direction:column;gap:2px;padding:8px 12px;background:var(--dsw-alias-bg-module-platform);border-radius:var(--dsw-radius-md)}',
      '.dshsk-destlabel{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.dshsk-destpath{font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary);word-break:break-all}',
      '.dshsk-list::-webkit-scrollbar,.dshsk-pre::-webkit-scrollbar,.dshsk-ddmenu::-webkit-scrollbar{width:8px;height:8px}',
      '.dshsk-list::-webkit-scrollbar-thumb,.dshsk-pre::-webkit-scrollbar-thumb,.dshsk-ddmenu::-webkit-scrollbar-thumb{background:var(--dsw-alias-scrollbar-bg-l2);border-radius:4px}',
      '.dshsk-list::-webkit-scrollbar-thumb:hover,.dshsk-pre::-webkit-scrollbar-thumb:hover,.dshsk-ddmenu::-webkit-scrollbar-thumb:hover{background:var(--dsw-alias-scrollbar-hover-l2)}',
      '.dshsk-list::-webkit-scrollbar-track,.dshsk-pre::-webkit-scrollbar-track,.dshsk-ddmenu::-webkit-scrollbar-track{background:transparent}',
    ].join('');

    const EN = {
      title: 'Skills', global: 'All user skills (global)', project: 'Project', refresh: 'Refresh',
      tabInstalled: 'Installed', tabFind: 'Find & install', tabGithub: 'GitHub install', tabImport: 'Import',
      search: 'Search skills.sh', searching: 'Searching...', clearSearch: 'Clear search',
      installTo: 'Install to', toGlobal: 'Global', toProject: 'Project',
      view: 'View', hide: 'Hide', noSkills: 'No skills found in this scope.',
      loading: 'Loading...', installs: 'installs', skipped: 'skipped', confirm: 'Install',
      cancel: 'Cancel', low: 'low installs', shadows: 'overrides',
      noMatch: 'No matches.', installing: 'Installing...', installed: 'Installed skills',
      tabBuiltIn: 'Built in',
      builtInHint: 'These ship with DSH or an installed plugin. They have no folder in a skills root, '
        + 'so they cannot be edited, updated or removed here.',
      builtInNone: 'No built-in skills.',
      filter: 'Filter installed skills by name or description', none: 'Nothing matches the filter.',
      modeAuto: 'Auto', modeManual: 'Manual',
      ctxOn: 'Injected into the model context automatically', ctxOff: 'Not invoked automatically; use /name',
      shared: 'shared link', notOwned: 'Ships with DSH or an installed plugin, so there is no folder in a skills root to remove.',
      shortLink: 'link', shortNotOwned: 'built-in', shortNoDir: 'no directory',
      uninstall: 'Remove', confirmDel: 'Confirm remove', delHintLink: 'Removes only the link; the source folder stays.',
      delHint: 'Deletes the skill folder from disk.',
      pickProject: 'Choose a project first', chooseProject: 'Select a project...',
      checkUpdates: 'Check all for updates', checking: 'Checking...', update: 'Update', updating: 'Updating...',
      hasUpdate: 'update available', upToDate: 'up to date', imported: 'imported', managed: 'installed here',
      noRecord: 'no source record', alreadyTag: 'already installed', reinstall: 'Reinstall',
      noChange: 'Already up to date; nothing was changed.',
      checkingRemote: 'Checking the repository first...',
      checked: 'checked', skillsWord: 'skills', withUpdates: 'with updates',
      autoHint: 'Checks compare commit ids, so nothing is downloaded.',
      discovering: 'DSH is still discovering skills, so a missing one may simply not be listed yet.',
      lastCheck: 'last check:', neverChecked: 'not yet',
      justNow: 'just now', minutesAgo: 'min ago', hoursAgo: 'h ago', daysAgo: 'd ago',
      importTitle: 'Import a local skill folder',
      srcPath: 'Skill folder or SKILL.md path', pickDir: 'Browse...',
      importMode: 'Import as', modeLink: 'Link', modeCopy: 'Copy',
      doImport: 'Import', importing: 'Importing...',
      linkHint: 'Link creates a junction: the original folder stays the source of truth.',
      copyHint: 'Copy duplicates the files into the skills root.',
      importNoUpdate: 'Imported skills are not checked for updates.',
      track: 'Track source',
      trackHint: 'Attach the repository this skill came from, so it can take part in update checks.',
      searchBtn: 'Search', found: 'Found', trackConfirm: 'Attach',
      matchesLocal: 'matches the local copy',
      differsLocal: 'differs from the local copy; attaching baselines what you have',
      localChanges: 'This skill has local changes.', overwrite: 'Update anyway',
      localEdited: 'edited here',
      noPicker: 'No directory picker is available in this build.',
      githubTitle: 'Install from a GitHub repository',
      ghUrl: 'owner/repo or GitHub link', ghRead: 'Read repository', ghReading: 'Reading repository...',
      ghPickHint: 'Select one skill, then install it.',
      ghRootPath: 'repository root',
      ghFollow: 'follows the branch', ghFixed: 'fixed version, not checked for updates',
      ghUpstream: 'GitHub', pinnedVersion: 'pinned version',
      ghInstall: 'Install this skill',
      ghOverwrite: 'Overwrite anyway',
      ghLocal: 'The installed copy has local changes. Overwriting replaces the whole folder.',
    };
    const ZH = {
      title: '技能', global: '全部用户技能（全局）', project: '项目', refresh: '刷新',
      tabInstalled: '已安装', tabFind: '搜索安装', tabGithub: 'GitHub 安装', tabImport: '导入',
      search: '搜索 skills.sh', searching: '搜索中…', clearSearch: '清除搜索',
      installTo: '安装到', toGlobal: '全局', toProject: '项目',
      view: '查看', hide: '收起', noSkills: '该范围内没有技能。',
      loading: '加载中…', installs: '安装量', skipped: '已跳过', confirm: '安装',
      cancel: '取消', low: '安装量偏低', shadows: '覆盖',
      noMatch: '没有匹配结果。', installing: '安装中…', installed: '已安装技能',
      tabBuiltIn: '内置',
      builtInHint: '这些技能随 DSH 或已安装的插件提供，技能目录里没有它们的文件夹，'
        + '因此不能在这里修改、更新或移除。',
      builtInNone: '没有内置技能。',
      filter: '按名称或描述筛选已安装技能', none: '没有符合筛选的技能。',
      modeAuto: '自动', modeManual: '手动',
      ctxOn: '自动注入到模型 context', ctxOff: '不自动调用，需用 /名称',
      shared: '共享链接', notOwned: '随 DSH 或已安装的插件提供，技能目录里没有它的文件夹，因此不可移除。',
      shortLink: '链接', shortNotOwned: '内置', shortNoDir: '无目录',
      uninstall: '移除', confirmDel: '确认移除', delHintLink: '仅删除链接，源目录不会被删除。',
      delHint: '将从磁盘删除该技能目录。',
      pickProject: '请先选择项目', chooseProject: '选择项目…',
      checkUpdates: '检查全部更新', checking: '检查中…', update: '更新', updating: '更新中…',
      hasUpdate: '有可用更新', upToDate: '已是最新', imported: '已导入', managed: '本面板安装',
      noRecord: '无来源记录', alreadyTag: '已安装', reinstall: '重新安装',
      noChange: '已是最新，未做任何改动。',
      checkingRemote: '正在先行检查仓库…',
      checked: '已检查', skillsWord: '个技能', withUpdates: '个有更新',
      autoHint: '检查只比对提交编号，不下载任何内容。',
      discovering: 'DSH 仍在发现技能，暂时没列出来的不一定是不存在。',
      lastCheck: '上次检查：', neverChecked: '尚未检查',
      justNow: '刚刚', minutesAgo: '分钟前', hoursAgo: '小时前', daysAgo: '天前',
      importTitle: '导入本地技能目录',
      srcPath: '技能目录或 SKILL.md 路径', pickDir: '浏览…',
      importMode: '导入方式', modeLink: '链接', modeCopy: '复制',
      doImport: '导入', importing: '导入中…',
      linkHint: '链接会创建 junction，原目录仍是唯一来源。',
      copyHint: '复制会把文件拷贝到技能目录。',
      importNoUpdate: '导入的技能不参与更新检查。',
      track: '关联来源',
      trackHint: '把这个技能的来源仓库告诉面板，之后它就能参与更新检查。',
      searchBtn: '搜索', found: '找到', trackConfirm: '确认关联',
      matchesLocal: '与本地一致',
      differsLocal: '与本地不同；关联会以你现有的内容作为基准',
      localChanges: '这个技能有本地改动。', overwrite: '仍然更新',
      localEdited: '本地已改',
      noPicker: '当前构建中没有可用的目录选择器。',
      githubTitle: '从 GitHub 仓库安装',
      ghUrl: 'owner/repo 或 GitHub 链接', ghRead: '读取仓库', ghReading: '正在读取仓库…',
      ghPickHint: '选择一个技能后安装。',
      ghRootPath: '仓库根目录',
      ghFollow: '跟随该分支', ghFixed: '固定版本，不检查更新',
      ghUpstream: 'GitHub', pinnedVersion: '固定版本',
      ghInstall: '安装这个技能',
      ghOverwrite: '确认覆盖',
      ghLocal: '本地副本已有改动，覆盖会替换整个目录。',
    };

    /** Last path segment, tolerating either separator. */
    const baseName = (p) => {
      const s = String(p).replace(/[\\/]+$/, '');
      const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf(String.fromCharCode(92)));
      return i >= 0 ? s.slice(i + 1) : s;
    };

    /**
     * Prefix for the tab/panel ARIA ids. Both the settings section and the
     * full page can mount the Panel at once, so ids must not be shared between
     * instances. Hosts whose React predates `useId` fall back to a constant
     * prefix; each panel's own tablist and panel still reference each other.
     */
    const useIdFn = typeof React.useId === 'function'
      ? React.useId
      : function () { return 'dshsk'; };

    function Dropdown(props) {
      const [open, setOpen] = React.useState(false);
      let current = null;
      for (const o of props.options) { if (o.value === props.value) { current = o; break; } }
      const label = current === null ? String(props.value) : current.label;
      const title = current !== null && current.title ? current.title : label;
      const items = props.options.map(function (o) {
        const name = h('span', { className: 'dshsk-ddname' }, o.label);
        const sub = (o.title && o.title !== o.label)
          ? h('span', { className: 'dshsk-ddsub' }, o.title) : null;
        return {
          id: 'opt:' + String(o.value),
          label: h('span', { className: 'dshsk-dditemlabel' }, name, sub),
        };
      });
      const trigger = h(ButtonC, {
        variant: 'outline', size: 'md', className: 'dshsk-ddtoggle',
        'aria-haspopup': 'menu', 'aria-expanded': open ? 'true' : 'false',
        onClick: function () { setOpen(!open); },
      },
        h('span', { className: 'dshsk-ddlabel' }, label),
        h('span', { className: 'dshsk-ddcaret' }, open ? '\u25B2' : '\u25BC'));
      return h(MenuC, {
        open: open,
        anchor: tip('ddtip', title, trigger),
        items: items,
        selectedId: 'opt:' + String(props.value),
        onSelect: function (id) {
          setOpen(false);
          let picked = null;
          for (const o of props.options) {
            if ('opt:' + String(o.value) === id) { picked = o; break; }
          }
          if (picked !== null && picked.value !== props.value) props.onChange(picked.value);
        },
        onClose: function () { setOpen(false); },
        align: 'start', side: 'bottom', portal: true,
        className: 'dshsk-dd',
      });
    }

    /**
     * Build the panel component for one owning context.
     * @param ctx - Client Cordis context.
     * @param deps.translate - `(key) => string`.
     * @param deps.store - shared update store, `{ get, subscribe, publish }`.
     * @param deps.subscribeLocale - `(fn) => unsubscribe`.
     * @returns the component registered into `settings.section`.
     */
    function createPanel(ctx, deps) {
      const store = deps.store;
      const subscribeLocale = deps.subscribeLocale;

      /** The folder picker, when this build ships one. */
      const pickDirectory = () => {
        const uw = ctx.uiWorkspace;
        if (uw === undefined || uw === null || typeof uw.pickDirectory !== 'function') {
          return Promise.reject(new Error('no picker'));
        }
        return Promise.resolve(uw.pickDirectory());
      };

      // ── following work that outlives this panel ──────────────────────────────
      //
      // An update or install is a host-side job (in DSH 0.4 a native ctx.jobs
      // job), so closing the panel no longer abandons it. The panel now listens
      // to the host's event stream instead of polling: the browser opens one
      // SSE connection while the panel is mounted and closes it on unmount.
      // Only the "already reported this one" set outlives a mount, so a reopened
      // panel does not repeat what it already said.
  const reportedJobs = new Set();
  /**
   * The host's catalog counter as of the list on screen, and whether that list
   * was built while discovery was still running. Both outlive a mount so a
   * reopened panel does not immediately reload or claim a half answer is final.
   */
  let catalogSeen = null;
  /** Latest project path, readable from the long-lived event listener. */
  let ppNow = '';
  /**
   * Last tab and scope chosen in this page session. Both slots render the same
   * Panel, so leaving settings and coming back — or stepping into the full
   * page and back — resumes where the user was instead of resetting to the
   * installed list in the global scope.
   */
  let lastView = 'installed';
  let lastScope = '';
  /**
   * GitHub install jobs this panel started, by job id: the row key the block
   * shows busy, the candidate's path, and the form generation that started it.
   * Ids are what the stream and the HTTP answer share, so a settled job clears
   * exactly the row that started it.
   */
  const ghJobs = {};
  /** Bumped whenever the GitHub form's answer is replaced or invalidated. */
  let ghGenNow = 0;

      function Panel(props) {
        // Rendered inside the main-area page, the page owns the title (an h1
        // above the frame), so the panel's own small title bar would repeat the
        // same word twice on one screen.
        const inPage = !!(props && props.inPage === true);
        const uid = String(useIdFn()).replace(/[^A-Za-z0-9_-]/g, '');
        const [boot, setBoot] = React.useState(null);
        const [view, setView] = React.useState(lastView);
        const [pp, setPpState] = React.useState(lastScope);
        ppNow = pp;
        const [skills, setSkills] = React.useState(null);
        const [inst, setInst] = React.useState({});
        const [updateMap, setUpdateMap] = React.useState(store.get());
        const [err, setErr] = React.useState('');
  const [busy, setBusy] = React.useState(false);
  // The list was answered while DSH was still discovering, so a missing skill
  // is not proof it is gone. Shown rather than hidden: an unexplained absence is
  // worse than a note that it is still being looked for.
  const [incomplete, setIncomplete] = React.useState(false);
        const [openName, setOpenName] = React.useState('');
        const [body, setBody] = React.useState(null);
        const [q, setQ] = React.useState('');
        const [res, setRes] = React.useState(null);
        const [serr, setSerr] = React.useState('');
        const [target, setTarget] = React.useState('global');
        const [note, setNote] = React.useState(null);
        const [searching, setSearching] = React.useState(false);
  // Installs in flight, keyed by `source/skillId`. One flag meant one install
  // at a time: a second click waited for the first to finish, which on a slow
  // link is minutes of doing nothing. Keyed, every row owns its own button
  // state and the host runs different repositories side by side.
  const [installingKeys, setInstallingKeys] = React.useState({});
        // "Install from a GitHub repository": the URL being read, the loading
        // and error state, the answer's candidates, the single selection and
        // the per-candidate overwrite confirmation.
        const [ghUrl, setGhUrl] = React.useState('');
        const [ghReading, setGhReading] = React.useState(false);
        const [ghErr, setGhErr] = React.useState('');
        const [ghInfo, setGhInfo] = React.useState(null);
        const [ghPick, setGhPick] = React.useState(null);
        const [ghBusy, setGhBusy] = React.useState({});
        const [ghConfirm, setGhConfirm] = React.useState(null);
        const [filter, setFilter] = React.useState('');
        // The built-in page keeps its own filter: sharing one box across two
        // lists meant switching tabs with a query that matched nothing there.
        const [bFilter, setBFilter] = React.useState('');
        const [, setTick] = React.useState(0);
        const [confirmDel, setConfirmDel] = React.useState('');
        const [deleting, setDeleting] = React.useState('');
        const [checking, setChecking] = React.useState(false);
        const [updatingName, setUpdatingName] = React.useState('');
        const [srcPath, setSrcPath] = React.useState('');
        const [impMode, setImpMode] = React.useState('link');
        const [importing, setImporting] = React.useState(false);
        // Attaching a repository to a skill the panel did not install. Kept in
        // one place because the flow is a small wizard: search, pick, confirm.
        const [adoptName, setAdoptName] = React.useState('');
        const [adoptQ, setAdoptQ] = React.useState('');
        const [adoptRes, setAdoptRes] = React.useState(null);
        const [adoptManual, setAdoptManual] = React.useState('');
        const [adoptPick, setAdoptPick] = React.useState(null);
        const [adoptPrev, setAdoptPrev] = React.useState(null);
        const [adoptErr, setAdoptErr] = React.useState('');
        const [adopting, setAdopting] = React.useState(false);
        // Set when an update would discard local edits, so the row can ask twice.
        const [confirmUpd, setConfirmUpd] = React.useState('');
        // The switch a write is in flight for. The primitives' Switch wants
        // `disabled` while the owner is writing, and a plain variable cannot
        // carry that across a render.
        const [toggleBusy, setToggleBusy] = React.useState('');

        const changeView = (next) => { lastView = next; setView(next); };
        const changeScope = (next) => { lastScope = next; setPpState(next); };

        React.useEffect(function () {
          setUpdateMap(store.get());
          return store.subscribe(setUpdateMap);
        }, []);
        React.useEffect(function () {
          if (typeof subscribeLocale !== 'function') return undefined;
          let off;
          try {
            off = subscribeLocale(function () { setTick(function (n) { return n + 1; }); });
          } catch (e) { return undefined; }
          return function () { try { if (typeof off === 'function') off(); } catch (e) {} };
        }, []);
        // Keeps "last checked 4 minutes ago" honest without a whole re-render
        // per second: once a minute is enough at this granularity.
        React.useEffect(function () {
          if (typeof setInterval !== 'function') return undefined;
          const timer = setInterval(function () { setTick(function (n) { return n + 1; }); }, 60000);
          return function () { clearInterval(timer); };
        }, []);

        const tt = (k) => deps.translate(k);
        const updates = updateMap[pp] || {};
        /** How long ago upstream last answered, in the panel's own words. */
        const lastCheckText = () => {
          const at = typeof store.checkedAt === 'function' ? store.checkedAt(pp) : 0;
          if (!at) return tt('neverChecked');
          const mins = Math.floor((Date.now() - at) / 60000);
          if (mins < 1) return tt('justNow');
          if (mins < 60) return mins + ' ' + tt('minutesAgo');
          const hours = Math.floor(mins / 60);
          if (hours < 24) return hours + ' ' + tt('hoursAgo');
          return Math.floor(hours / 24) + ' ' + tt('daysAgo');
        };
        /**
         * One status line for the whole panel: a finished install or a failed
         * update reports in the head band and stays visible when the user
         * moves to another tab, instead of vanishing with the tab change.
         */
        const say = (text) => setNote({ text: String(text) });
        const clearNote = () => setNote(null);
        const mark = (key, value, scope) => {
          const target = typeof scope === 'string' ? scope : ppNow;
          const current = (store.get() && store.get()[target]) || {};
          const next = Object.assign({}, current);
          if (value === null) delete next[key]; else next[key] = value;
          store.publish(target, next);
        };

        const load = (projectPath) => {
          setBusy(true); setErr('');
          hostCall('list', { projectPath: projectPath || '' }).then(function (r) {
            if (r && r.ok) {
              setSkills(r.skills);
              setInst(r.installed || {});
              setIncomplete(r.complete === false);
              // Remember where the host's catalog counter stood for this answer,
              // so the next poll can tell "still the same" from "someone
              // changed something".
              catalogSeen = typeof r.revision === 'number' ? r.revision : null;
              setBoot(function (b) { return b ? Object.assign({}, b, { globalRoot: r.globalRoot }) : b; });
            } else { setSkills([]); setErr((r && r.error) || 'Could not list skills.'); }
            setBusy(false);
          }).catch(function (e) { setErr(String(e && e.message ? e.message : e)); setBusy(false); });
        };

        React.useEffect(function () {
          let alive = true;
          hostCall('bootstrap', {}).then(function (r) {
            if (!alive) return;
            setBoot(r || {});
            // A remembered scope survives only while the registry still lists
            // it. A workspace removed in another window must not leave the
            // panel asking every endpoint about a directory that is gone.
            const listed = (r && Array.isArray(r.projects)) ? r.projects : [];
            const keep = lastScope !== '' && listed.some(function (p) {
              return p && String(p.path) === lastScope;
            });
            const scope = keep ? lastScope : '';
            if (!keep && lastScope !== '') { lastScope = ''; setPpState(''); }
            setBusy(true);
            hostCall('list', { projectPath: scope }).then(function (lr) {
              if (!alive) return;
              if (lr && lr.ok) { setSkills(lr.skills); setInst(lr.installed || {}); }
              else { setSkills([]); setErr((lr && lr.error) || 'Could not list skills.'); }
              setBusy(false);
            }).catch(function (e) { if (alive) { setErr(String(e && e.message ? e.message : e)); setBusy(false); } });
          }).catch(function (e) { if (alive) { setErr(String(e && e.message ? e.message : e)); setBusy(false); } });
          return function () { alive = false; };
        }, []);

        const onProject = (v) => {
          changeScope(v); setOpenName(''); setBody(null); clearNote(); setFilter('');
          setConfirmDel(''); load(v);
        };
        const onToggleBody = (name) => {
          if (openName === name) { setOpenName(''); setBody(null); return; }
          setOpenName(name); setBody(null);
          hostCall('body', { name: name, projectPath: pp }).then(function (r) {
            if (r && r.ok) setBody(r);
            else setBody({ ok: false, error: (r && r.error) || 'Could not read the skill.' });
          }).catch(function (e) { setBody({ ok: false, error: String(e && e.message ? e.message : e) }); });
        };
        const setOne = (name, value) => {
          setSkills(function (cur) {
            if (!Array.isArray(cur)) return cur;
            return cur.map(function (x) {
              return x.name === name ? Object.assign({}, x, { modelInvocable: value }) : x;
            });
          });
        };
        // A successful remove has to leave the list at once. The host also
        // reconciles the next `list`, but waiting for that round trip keeps a
        // deleted row on screen for as long as it takes — and if the catalog
        // still answers for the skill, the row never goes away on its own.
        const dropOne = (name) => {
          setSkills(function (cur) {
            if (!Array.isArray(cur)) return cur;
            return cur.filter(function (x) { return x.name !== name; });
          });
        };
        const onSetEnabled = (s, next) => {
          if (toggleBusy === s.name) return;
          setToggleBusy(s.name);
          setOne(s.name, next);
          hostCall('set-enabled', { name: s.name, projectPath: pp, enabled: next }).then(function (r) {
            setToggleBusy('');
            if (r && r.ok) { clearNote(); return; }
            setOne(s.name, !next); say('FAILED: ' + ((r && r.error) || 'unknown error'));
          }).catch(function (e) {
            setToggleBusy(''); setOne(s.name, !next);
            say('FAILED: ' + String(e && e.message ? e.message : e));
          });
        };
        const onUninstall = (s) => {
          if (confirmDel !== s.name) { setConfirmDel(s.name); clearNote(); return; }
          setConfirmDel(''); setDeleting(s.name); clearNote();
          hostCall('uninstall', { name: s.name, projectPath: pp }).then(function (r) {
            setDeleting('');
            if (r && r.ok) {
              mark(s.name, null, pp);
              say('REMOVED ' + r.name + (r.linked ? ' (link only)' : ''));
              setOpenName(''); setBody(null); dropOne(s.name); load(pp);
            } else {
              say('FAILED: ' + ((r && r.error) || 'unknown error') + (r && r.detail ? ' | ' + r.detail : ''));
            }
          }).catch(function (e) { setDeleting(''); say('FAILED: ' + String(e && e.message ? e.message : e)); });
        };
        const onCheck = () => {
          setChecking(true); clearNote();
          // Pressing the button is a request for a fresh answer, so it bypasses
          // both the reuse window and any stored result.
          hostCall('check-updates', { projectPath: pp, force: true }).then(function (r) {
            setChecking(false);
            if (r && r.ok) {
              const u = r.updates || {};
              store.publish(pp, u, r.checkedAt || 0);
              let total = 0;
              for (const x of all) {
                // A fixed GitHub version is never checked, so it does not count.
                if (x.mode === 'install' && !(x.github && x.github.pinned)) total += 1;
              }
              let n = 0;
              for (const k in u) { if (u[k] !== undefined && u[k] !== null && u[k].status === 'update') n += 1; }
              say(tt('checked') + ' ' + total + ' ' + tt('skillsWord') + '  \u00B7  ' + n + ' ' + tt('withUpdates'));
            } else { say('FAILED: ' + ((r && r.error) || 'update check failed')); }
          }).catch(function (e) { setChecking(false); say('FAILED: ' + String(e && e.message ? e.message : e)); });
        };
        /**
         * Report one settled job, in the panel's own words, exactly once.
         *
         * The outcome is read from the job's stored result, so it reads the same
         * whether the panel watched it finish or found it finished on reopening.
         */
        const reportJob = (job) => {
          if (!job || reportedJobs.has(job.id)) return;
          reportedJobs.add(job.id);
          if (reportedJobs.size > 200) reportedJobs.delete(reportedJobs.values().next().value);
          setUpdatingName('');
          const scope = typeof job.projectPath === 'string' ? job.projectPath : ppNow;
          const r = job.result;
          if (job.state === 'failed' || r === null || r === undefined) {
            say('FAILED: ' + (job.error || (r && r.error) || 'update failed'));
            return;
          }
          if (!r.ok) {
            // An update replaces the folder outright, so a copy with local edits
            // has to be confirmed before they are discarded.
            if (r.locallyModified) {
              setConfirmUpd(job.name);
              say(tt('localChanges'));
              return;
            }
            setConfirmUpd('');
            say('FAILED: ' + (r.error || 'update failed'));
            return;
          }
          setConfirmUpd('');
          if (r.upToDate) {
            mark(job.name, { status: 'current', ...(r.rebased === true ? { rebased: true } : {}) }, scope);
            say(tt('noChange') + '  [' + job.name + ']');
            return;
          }
          // The update just wrote current upstream content, so the row is
          // current from now on: the Update button grays out and the update
          // count drops. Deleting the entry here made the button clickable
          // again. `rebased` is kept only when the host actually reports it.
          mark(job.name, { status: 'current', ...(r.rebased === true ? { rebased: true } : {}) }, scope);
          say('UPDATED ' + r.name + ' (' + r.written.length + ' entries, ' + String(r.via) + ')');
          if (scope === ppNow) load(scope);
        };

        /**
         * Show a job the stream told us about.
         *
         * Progress arrives as `job` frames, so there is no timer here: while it
         * runs the note says what phase it is in, which is the whole difference
         * between "working" and "silently stuck" on a slow download.
         */
        const followJob = (job) => {
          if (!job || reportedJobs.has(job.id)) return;
          if (job.state !== 'running') { reportJob(job); return; }
          setUpdatingName(job.name);
          if (job.phase) say(job.name + ': ' + job.phase + '…');
        };

        const onUpdate = (s, force) => {
          setUpdatingName(s.name); clearNote();
          if (force !== true) say(tt('checkingRemote'));
          hostCall('update', { name: s.name, projectPath: pp, force: force === true })
            .then(function (r) {
              if (!r || !r.ok) {
                setUpdatingName('');
                setConfirmUpd('');
                say('FAILED: ' + ((r && r.error) || 'update failed'));
                return;
              }
              // The answer is a job id, not a result: the work belongs to the
              // host now, and that is what lets this panel be closed.
              followJob(r.job);
            })
            .catch(function (e) { setUpdatingName(''); say('FAILED: ' + String(e && e.message ? e.message : e)); });
        };

        // One event stream per open panel. The host pushes the catalog revision
        // and every job's lifecycle and progress; there is nothing to poll while
        // the panel is open and nothing running while it is closed. EventSource
        // reconnects by itself, and the host replays current jobs and revision
        // on every connection, so a reconnect catches up on what it missed —
        // including work that settled while the panel was closed.
        React.useEffect(function () {
          if (typeof EventSource === 'undefined') return undefined;
          let es = null;
          let alive = true;
          const onEvent = function (ev) {
            if (!alive) return;
            let msg;
            try { msg = JSON.parse(ev.data); } catch (e) { return; }
            if (ev.type === 'catalog') {
              if (msg.revision === undefined || msg.revision === null) return;
              if (catalogSeen === null) { catalogSeen = msg.revision; return; }
              if (msg.revision !== catalogSeen) { catalogSeen = msg.revision; load(ppNow); }
              return;
            }
            if (ev.type !== 'job' || !msg || !msg.id) return;
            if (msg.kind === 'update') {
              if (msg.state === 'running') followJob(msg);
              else reportJob(msg);
              return;
            }
            if (msg.kind === 'install') {
              // The key is the row's identity (source/skillId); a job with no
              // key (started before a reload) falls back to its skill id.
              const key = msg.key || msg.name;
              if (msg.state === 'running') followInstall(msg, key);
              else reportInstall(msg);
            }
          };
          try {
            es = new EventSource(CHANNEL + '/events');
            es.addEventListener('catalog', onEvent);
            es.addEventListener('job', onEvent);
          } catch (e) {
            es = null;
          }
          return function () {
            alive = false;
            if (es !== null) { es.close(); es = null; }
          };
        }, []);

        // ── attaching a source to a skill the panel did not install ───────────
        const closeAdopt = () => {
          setAdoptName(''); setAdoptRes(null); setAdoptPrev(null);
          setAdoptPick(null); setAdoptErr(''); setAdoptManual('');
        };
        const onAdoptOpen = (s) => {
          if (adoptName === s.name) { closeAdopt(); return; }
          setAdoptName(s.name); setAdoptQ(s.name); setAdoptRes(null);
          setAdoptPrev(null); setAdoptPick(null); setAdoptErr(''); setAdoptManual('');
          clearNote();
          // Prefilled with the skill's own folder name, which is usually enough
          // to land on the right entry without typing.
          hostCall('search', { query: s.name }).then(function (r) {
            if (r && r.ok) setAdoptRes(r.results.slice(0, 8));
          }).catch(function () {});
        };
        const onAdoptSearch = () => {
          setAdoptRes(null); setAdoptPrev(null); setAdoptPick(null); setAdoptErr('');
          hostCall('search', { query: adoptQ }).then(function (r) {
            if (r && r.ok) setAdoptRes(r.results.slice(0, 8));
            else setAdoptErr((r && r.error) || 'Search failed.');
          }).catch(function (e) { setAdoptErr(String(e && e.message ? e.message : e)); });
        };
        // Phase one: read the repository and report what is in it, without
        // touching the manifest. Nothing is attached until this is confirmed.
        const onAdoptLook = (source, skillId) => {
          setAdoptErr(''); setAdoptPrev(null); setAdopting(true);
          setAdoptPick({ source: source, skillId: skillId });
          hostCall('adopt', { name: adoptName, source: source, skillId: skillId, projectPath: pp })
            .then(function (r) {
              setAdopting(false);
              if (r && r.ok) setAdoptPrev(r);
              else setAdoptErr((r && r.error) || 'Could not read that repository.');
            })
            .catch(function (e) { setAdopting(false); setAdoptErr(String(e && e.message ? e.message : e)); });
        };
        const onAdoptConfirm = () => {
          if (adoptPick === null) return;
          setAdopting(true); setAdoptErr('');
          hostCall('adopt', {
            name: adoptName,
            source: adoptPick.source,
            skillId: adoptPick.skillId,
            projectPath: pp,
            confirm: true,
          }).then(function (r) {
            setAdopting(false);
            if (r && r.ok) {
              closeAdopt();
              say('TRACKED ' + r.name + '  ->  ' + r.source);
              load(pp);
            } else { setAdoptErr((r && r.error) || 'Could not attach that source.'); }
          }).catch(function (e) { setAdopting(false); setAdoptErr(String(e && e.message ? e.message : e)); });
        };
        const onSearch = () => {
          setSearching(true); setSerr(''); setRes(null); clearNote();
          hostCall('search', { query: q }).then(function (r) {
            if (!r || !r.ok) { setSerr((r && r.error) || 'Search failed.'); setSearching(false); return; }
            setRes(r.results); setSearching(false);
          }).catch(function (e) { setSerr(String(e && e.message ? e.message : e)); setSearching(false); });
        };
        const keyOf = (r) => r.source + '/' + r.skillId;

        /**
         * Hand the skill over to whoever documents it, in a new tab.
         *
         * Deliberately the ONLY thing the panel does with a search result the
         * user has not installed. Reading a description or a SKILL.md here would
         * mean pulling a stranger's content onto this machine before any
         * decision had been made, and the archive fallback made that worse by
         * extracting a whole repository into the temp directory.
         *
         * Two destinations, because they answer different questions. GitHub is
         * the source of truth: the real SKILL.md and whatever ships beside it.
         * The directory page is the curated view, with a rendered summary and an
         * install command, but only a summary. Neither is fetched by this panel.
         */
        const openExternal = (url) => {
          const opened = window.open(url, '_blank', 'noopener,noreferrer');
          if (opened !== null && opened !== undefined) opened.opener = null;
        };

        /**
         * Whether a skills.sh `source` names a GitHub repository.
         *
         * Most entries do, but the directory also indexes skills from other
         * registries (smithery.ai, modelscope.cn) where a GitHub link would
         * 404. GitHub owners cannot contain a dot, so a dotted first segment is
         * the tell — and it costs no request to check.
         */
        const isGithubSource = (source) => /^[^/.]+\/[^/]+$/.test(String(source));

        const installKey = (r) => String(r.source) + '/' + String(r.skillId);
        const setInstallingOne = (key, on) => {
          setInstallingKeys(function (prev) {
            const next = Object.assign({}, prev);
            if (on) next[key] = true; else delete next[key];
            return next;
          });
        };

        /**
         * Report a finished install, once, whoever was watching.
         *
         * Read from the job's stored result, so it reads the same whether this
         * panel followed the job or found it finished after a reopen.
         */
        const reportInstall = (job) => {
          if (!job || reportedJobs.has(job.id)) return;
          reportedJobs.add(job.id);
          if (reportedJobs.size > 200) reportedJobs.delete(reportedJobs.values().next().value);
          const scope = typeof job.projectPath === 'string' ? job.projectPath : ppNow;
          setInstallingOne(job.key || job.name, false);
          // The GitHub block tracks its own row by the key it computed when it
          // started the job; the job id is what the HTTP answer and the stream
          // share, so a settled job clears exactly the row that started it.
          const gh = ghJobs[String(job.id)];
          if (gh) {
            delete ghJobs[String(job.id)];
            setGhBusy(function (prev) {
              if (prev[gh.key] !== true) return prev;
              const next = Object.assign({}, prev);
              delete next[gh.key];
              return next;
            });
          }
          const r = job.result;
          if (job.state === 'failed' || r === null || r === undefined) {
            say('FAILED: ' + (job.error || (r && r.error) || 'install failed'));
            return;
          }
          if (r.ok) {
            mark(r.name, null, scope);
            say('OK ' + r.name + ' -> ' + r.dir + ' (' + r.written.length + ' entries, ' + String(r.via) + ')');
            if (scope === ppNow) load(scope);
            return;
          }
          // A same-source reinstall of a locally edited copy is refused until
          // confirmed. The confirmation belongs on that candidate's row, and
          // only while the form still shows the answer that produced the job.
          if (r.locallyModified && gh) {
            if (gh.gen === ghGenNow) setGhConfirm(gh.rel);
            say(tt('ghLocal'));
            return;
          }
          const d2 = r.error
            || ((r.failed && r.failed.length) ? r.failed.join('; ') : 'unknown error');
          say('FAILED: ' + d2);
        };

        /** Show an install job the stream told us about; its row shows busy. */
        const followInstall = (job, key) => {
          if (!job) return;
          if (job.state !== 'running') { reportInstall(job); return; }
          if (reportedJobs.has(job.id)) return;
          setInstallingOne(key, true);
        };

        const onInstall = (item) => {
          const key = installKey(item);
          clearNote();
          setInstallingOne(key, true);
          hostCall('install', { source: item.source, skillId: item.skillId, target: target, projectPath: pp })
            .then(function (r) {
              if (!r || !r.ok) { setInstallingOne(key, false); say('FAILED: ' + ((r && r.error) || 'install failed')); return; }
              // A job id, not a result: the download belongs to the host now, so
              // several can be in flight and none of them dies with the panel.
              const job = Object.assign({}, r.job, { key: key });
              followInstall(job, key);
            })
            .catch(function (e) { setInstallingOne(key, false); say('FAILED: ' + String(e && e.message ? e.message : e)); });
        };
        // ── installing straight from a GitHub repository ──────────────────────
        //
        // The inspect call only reads and lists; writing starts with the second
        // call, which is a host-side job exactly like a skills.sh install. The
        // server re-parses the URL and re-locates the path; the client sends
        // the URL, the chosen path and the scope, nothing else.
        const ghKeyOf = (info, c) => String(info.source) + '@' + String(info.refName) + '/'
          + (c.rel || c.name);
        const onGithubUrl = (v) => {
          // A different URL invalidates the previous answer and anything a
          // settled job might still ask about it.
          ghGenNow += 1;
          setGhUrl(v); setGhErr(''); setGhInfo(null); setGhPick(null);
          setGhConfirm(null); setGhReading(false);
        };
        const onGithubRead = () => {
          ghGenNow += 1;
          const gen = ghGenNow;
          setGhReading(true); setGhErr(''); setGhInfo(null); setGhPick(null);
          setGhConfirm(null); clearNote();
          hostCall('github-inspect', { url: ghUrl }).then(function (r) {
            if (gen !== ghGenNow) return;
            setGhReading(false);
            if (!r || !r.ok) { setGhErr((r && r.error) || 'Could not read that repository.'); return; }
            const list = Array.isArray(r.candidates) ? r.candidates : [];
            setGhInfo(Object.assign({}, r, { candidates: list }));
            // One candidate needs no choice: it is selected and installable at once.
            setGhPick(list.length === 1 ? list[0].rel : null);
          }).catch(function (e) {
            if (gen !== ghGenNow) return;
            setGhReading(false); setGhErr(String(e && e.message ? e.message : e));
          });
        };
        const setGhBusyOne = (key, on) => {
          setGhBusy(function (prev) {
            const next = Object.assign({}, prev);
            if (on) next[key] = true; else delete next[key];
            return next;
          });
        };
        const onGithubInstall = (c, force) => {
          if (ghInfo === null) return;
          const key = ghKeyOf(ghInfo, c);
          setGhConfirm(null); setGhErr(''); clearNote();
          setGhBusyOne(key, true);
          hostCall('github-install', {
            url: ghUrl, path: c.rel, target: target, projectPath: pp, force: force === true,
          }).then(function (r) {
            if (!r || !r.ok) {
              setGhBusyOne(key, false);
              setGhErr((r && r.error) || 'Could not start the install.');
              return;
            }
            const job = r.job || {};
            ghJobs[String(job.id)] = { key: key, rel: c.rel, gen: ghGenNow };
            // Its running and settled frames arrive on the shared SSE stream;
            // reportInstall clears this row's busy flag by the job id.
            followInstall(Object.assign({}, job, { key: job.key || key }), job.key || key);
          }).catch(function (e) {
            setGhBusyOne(key, false);
            setGhErr(String(e && e.message ? e.message : e));
          });
        };
        const onBrowse = () => {
          pickDirectory().then(
            function (p) { if (typeof p === 'string' && p.length > 0) setSrcPath(p); },
            function () { say('FAILED: ' + tt('noPicker')); },
          );
        };
        const onImport = () => {
          setImporting(true); clearNote();
          hostCall('import-skill', { sourcePath: srcPath, mode: impMode, target: target, projectPath: pp })
            .then(function (r) {
              setImporting(false);
              if (r && r.ok) {
                say('IMPORTED ' + r.name + ' -> ' + r.dir + ' (' + String(r.mode) + ')');
                setSrcPath(''); load(pp);
              } else { say('FAILED: ' + ((r && r.error) || 'import failed')); }
            }).catch(function (e) { setImporting(false); say('FAILED: ' + String(e && e.message ? e.message : e)); });
        };

        const projects = (boot && boot.projects) ? boot.projects : [];
        const all = skills || [];
        // Two kinds of skill, two kinds of row. A built-in ships inside DSH or an
        // installed plugin — nothing about it can be changed here — while the
        // rest are folders in a skills root that this panel can toggle, update
        // and remove. Mixed together they read as one list where half the rows
        // are missing their controls for no visible reason, so they get a page
        // each: an "Installed" tab holding only rows that can act, and a
        // "Built in" tab holding the ones that cannot.
        const isBuiltIn = (s) => s.ownerNote === 'not-owned' || s.ownerNote === 'no-directory';
        const matches = (needle) => (s) =>
          (s.name + ' ' + s.description + ' ' + s.source).toLowerCase().indexOf(needle) >= 0;
        const needle = filter.trim().toLowerCase();
        const shown = (needle === '' ? all : all.filter(matches(needle)))
          .filter(function (s) { return !isBuiltIn(s); });
        const builtInAll = all.filter(isBuiltIn);
        const bNeedle = bFilter.trim().toLowerCase();
        const builtInShown = bNeedle === '' ? builtInAll : builtInAll.filter(matches(bNeedle));
        const updCount = Object.keys(updates).filter(function (k) {
          return updates[k] !== undefined && updates[k] !== null && updates[k].status === 'update';
        }).length;
        const shortReason = (n2) => {
          if (n2 === 'link') return tt('shortLink');
          if (n2 === 'no-directory') return tt('shortNoDir');
          return tt('shortNotOwned');
        };
        const updateTag = (name) => {
          const u = updates[name];
          if (u === undefined) return null;
          // Official Tag tones: an available update is informational, a current
          // copy is healthy, an unknown source is neutral, and a failed check
          // needs attention without claiming a failure of the skill itself.
          if (u.status === 'update') return tagEl('up', 'info', tt('hasUpdate'));
          if (u.status === 'current') return tagEl('up', 'success', tt('upToDate'));
          if (u.status === 'no-record') return tagEl('up', 'outline', tt('noRecord'));
          return tagEl('up', 'warning', 'unreachable');
        };

        const renderSkill = (s) => {
          const hasUpd = updates[s.name] !== undefined && updates[s.name] !== null
            && updates[s.name].status === 'update';
          const tags = [tagEl('src', 'neutral', s.source)];
          // A direct GitHub install names its upstream beside the local source
          // tag, with the repository path when the skill is nested, and says
          // when it is pinned to a fixed ref.
          if (s.github) {
            const upstream = String(s.github.source || '')
              + (s.github.path ? ' / ' + s.github.path : '');
            tags.push(tagEl('gh', 'neutral', tt('ghUpstream') + ' ' + upstream,
              tt('ghUpstream') + ': ' + upstream
                + (s.github.refName ? ' @ ' + s.github.refName : '')));
            if (s.github.pinned) {
              tags.push(tagEl('pin', 'warning', tt('pinnedVersion')));
            }
          }
          if (s.userInvocable) tags.push(tagEl('ui', 'neutral', '/' + s.name));
          if (s.mode === 'install' || s.mode === 'link' || s.mode === 'copy') {
            tags.push(tagEl('mg', 'neutral', s.mode === 'install' ? tt('managed') : tt('imported')));
          }
          if (s.shadowsGlobal) {
            tags.push(tagEl('sh', 'warning', tt('shadows') + ' ' + s.shadowsGlobal));
          }
          const ut = updateTag(s.name);
          if (ut !== null) tags.push(ut);
          // The baseline answers a second question besides "has upstream moved":
          // whether this copy still matches what was installed.
          if (updates[s.name] !== undefined && updates[s.name] !== null
            && updates[s.name].locallyModified === true) {
            tags.push(tagEl('lm', 'warning', tt('localEdited')));
          }

          const control = s.togglable
            ? h('div', { className: 'dshsk-ctl', key: 'ctl' },
                h('span', { className: 'dshsk-ctllabel' }, s.modelInvocable ? tt('modeAuto') : tt('modeManual')),
                h(SwitchC, {
                  checked: !!s.modelInvocable,
                  label: s.modelInvocable ? tt('ctxOn') : tt('ctxOff'),
                  disabled: toggleBusy === s.name,
                  onChange: function (next) { onSetEnabled(s, next); },
                }))
            : tagEl('ctl', 'outline', shortReason(s.ownerNote),
                s.ownerNote === 'link' ? tt('shared') : tt('notOwned'));

          const actions = [
            h(ButtonC, { variant: 'ghost', size: 'sm', key: 'view',
              onClick: function () { onToggleBody(s.name); } },
              openName === s.name ? tt('hide') : tt('view')),
          ];
          // A fixed GitHub version is never checked for updates, so there is
          // nothing for an Update button to do; it is not offered.
          if (s.mode === 'install' && !(s.github && s.github.pinned)) {
            const st = updates[s.name];
            const fresh = st !== undefined && st.status === 'update';
            // A record whose upstream baseline had to be re-established answers
            // "current" without having compared anything, so Update stays
            // available rather than being closed off on a claim nobody made.
            const known = st !== undefined && st.status === 'current' && st.rebased !== true;
            const upProps = {
              variant: fresh ? 'primary' : 'ghost', size: 'sm',
              disabled: updatingName === s.name || known,
              onClick: function () { onUpdate(s); },
            };
            const upLabel = updatingName === s.name ? tt('updating') : tt('update');
            actions.push(known
              ? tip('up', tt('noChange'), h(ButtonC, upProps, upLabel))
              : h(ButtonC, Object.assign({ key: 'up' }, upProps), upLabel));
          }
          // A skill the panel did not install has no recorded source, so every
          // check skips it. Offer to attach one — that is the only way in,
          // because nothing on disk says where the folder came from.
          if (s.mode === undefined) {
            actions.push(h(ButtonC, { variant: 'ghost', size: 'sm', key: 'tr',
              onClick: function () { onAdoptOpen(s); } },
              adoptName === s.name ? tt('cancel') : tt('track')));
          } else if (confirmUpd === s.name) {
            actions.push(h('span', { className: 'dshsk-muted', key: 'uhint' }, tt('localChanges')));
            actions.push(h(ButtonC, { variant: 'ghost', size: 'sm', className: 'dshsk-action-danger', key: 'fu',
              disabled: updatingName === s.name,
              onClick: function () { onUpdate(s, true); } }, tt('overwrite')));
            actions.push(h(ButtonC, { variant: 'ghost', size: 'sm', key: 'fx',
              onClick: function () { setConfirmUpd(''); } }, tt('cancel')));
          }
          // A skill that ships with DSH or a plugin has no folder in a skills
          // root, and the host refuses to remove one. Offering the button anyway
          // only teaches the user that clicking it fails, so it is not offered.
          // A link is different: the folder is elsewhere, but the entry here is
          // ours to take away.
          //
          // `ownerNote` is null for an ordinary skill — not undefined — so both
          // have to pass. Checking only `undefined` once hid the button on every
          // row, which is exactly the bug that only a running panel shows.
          const removable = s.ownerNote === null || s.ownerNote === undefined || s.ownerNote === 'link';
          if (removable) {
            // Arming swaps the label of the button already here. Anything added
            // in FRONT of it — which is what the hint used to be — pushes the
            // row sideways and makes the confirm land somewhere other than the
            // button just pressed. Anything added AFTER it moves nothing.
            actions.push(confirmDel === s.name
              ? h(ButtonC, { variant: 'ghost', size: 'sm', className: 'dshsk-action-danger', key: 'del',
                  disabled: deleting === s.name, onClick: function () { onUninstall(s); } }, tt('confirmDel'))
              : h(ButtonC, { variant: 'ghost', size: 'sm', className: 'dshsk-action-danger', key: 'del',
                  disabled: deleting === s.name, onClick: function () { onUninstall(s); } }, tt('uninstall')));
            // Backing out belongs with the other controls, next to the one it
            // undoes — and after it, so the confirm keeps its place.
            if (confirmDel === s.name) {
              actions.push(h(ButtonC, { variant: 'ghost', size: 'sm', key: 'cx',
                onClick: function () { setConfirmDel(''); } }, tt('cancel')));
            }
          }

          // Only the sentence goes under the row: it is the part that can grow
          // long, and moving it here is what keeps the controls still.
          const deleteHint = removable && confirmDel === s.name
            ? h('div', { className: 'dshsk-hintrow', key: 'delhint' },
                h('span', { className: 'dshsk-muted', key: 'h' },
                  s.ownerNote === 'link' ? tt('delHintLink') : tt('delHint')))
            : null;

          const kids = [
            h('div', { className: 'dshsk-rowmain', key: 'main' },
              h('div', { className: 'dshsk-rowtext', key: 'txt' },
                h('div', { className: 'dshsk-top', key: 'top' },
                  hasUpd ? h('span', { className: 'dshsk-dot', key: 'dot' }) : null,
                  h('span', { className: 'dshsk-name' }, s.name), tags),
                h('div', { className: 'dshsk-desc', key: 'd' }, s.description),
                s.dir ? h('div', { className: 'dshsk-muted', key: 'p' }, s.dir) : null),
              control),
            h('div', { className: 'dshsk-bar', key: 'b' }, actions),
            deleteHint,
          ];
          if (openName === s.name && body) {
            kids.push(body.ok
              ? h('pre', { className: 'dshsk-pre', key: 'pre' }, body.content)
              : h('div', { className: 'dshsk-err', key: 'e' }, body.error));
          }
          if (adoptName === s.name) {
            const choices = (adoptRes || []).map(function (r) {
              const ck = r.source + '/' + r.skillId;
              return h('div', { className: 'dshsk-bar', key: ck },
                h('span', { className: 'dshsk-muted', key: 'n' }, ck),
                h(ButtonC, { variant: 'ghost', size: 'sm', key: 'p', disabled: adopting,
                  onClick: function () { onAdoptLook(r.source, r.skillId); } }, tt('track')));
            });
            const prev = adoptPrev;
            kids.push(h('div', { className: 'dshsk-detail', key: 'adopt' }, [
              h('div', { className: 'dshsk-ctllabel', key: 'h' }, tt('trackHint')),
              h('div', { className: 'dshsk-bar', key: 'q' },
                h(SearchBox, { className: 'dshsk-input', value: adoptQ, placeholder: tt('search'),
                  'aria-label': tt('search'),
                  clearLabel: tt('clearSearch'), onChange: setAdoptQ }),
                h(ButtonC, { variant: 'ghost', size: 'md', key: 'go', disabled: adopting,
                  onClick: onAdoptSearch }, tt('searchBtn'))),
              choices.length > 0 ? h('div', { key: 'list' }, choices) : null,
              h('div', { className: 'dshsk-bar', key: 'm' },
                h(InputC, { className: 'dshsk-input', value: adoptManual, placeholder: 'owner/repo',
                  'aria-label': 'owner/repo',
                  onChange: function (e) { setAdoptManual(e.target.value); } }),
                h(ButtonC, { variant: 'ghost', size: 'md', key: 'mg',
                  disabled: adopting || adoptManual === '',
                  onClick: function () { onAdoptLook(adoptManual, s.name); } }, tt('track'))),
              adoptErr !== '' ? h('div', { className: 'dshsk-err', key: 'e' }, adoptErr) : null,
              // Phase one's answer: what the repository holds, shown before
              // anything is written.
              prev !== null ? h('div', { key: 'pv' }, [
                h('div', { className: 'dshsk-muted', key: 'f' },
                  tt('found') + ': ' + prev.found.name + '  \u00B7  ' + prev.found.skillPath
                    + '  \u00B7  ' + prev.found.fileCount + ' files'),
                h('div', { className: 'dshsk-muted', key: 'm2' },
                  prev.matchesUpstream ? tt('matchesLocal') : tt('differsLocal')),
                h('div', { className: 'dshsk-bar', key: 'b' },
                  h(ButtonC, { variant: 'primary', size: 'md', key: 'ok',
                    disabled: adopting, onClick: onAdoptConfirm }, tt('trackConfirm')),
                  h(ButtonC, { variant: 'ghost', size: 'md', key: 'no',
                    disabled: adopting, onClick: closeAdopt }, tt('cancel'))),
              ]) : null,
            ]));
          }
          return h('div', { className: 'dshsk-row', key: s.name }, kids);
        };

        const renderResult = (r) => {
          const k = keyOf(r);
          const have = inst[k];
          const tags = [
            tagEl('s', 'neutral', r.source),
            tagEl('i', 'neutral', tt('installs') + ' ' + r.installs),
          ];
          if (have) tags.push(tagEl('have', 'success', tt('alreadyTag')));
          else if (r.installs < 100) tags.push(tagEl('l', 'warning', tt('low')));
          // Name, source and install count only. Nothing about the skill itself
          // is fetched to render this row; the panel does not pull a stranger's
          // content down until the user asks for it, and then only by name.
          const kids = [
            h('div', { className: 'dshsk-rowtext', key: 'txt' },
              h('div', { className: 'dshsk-top', key: 't' }, h('span', { className: 'dshsk-name' }, r.name), tags)),
            h('div', { className: 'dshsk-bar', key: 'b' },
              isGithubSource(r.source) ? h(ButtonC, { variant: 'ghost', size: 'sm', key: 'gh',
                onClick: function () { openExternal('https://github.com/' + r.source); } }, 'GitHub') : null,
              h(ButtonC, { variant: 'ghost', size: 'sm', key: 'sh',
                onClick: function () { openExternal('https://www.skills.sh/' + k); } }, 'skills.sh'),
              h(ButtonC, { variant: have ? 'ghost' : 'primary', size: 'sm', key: 'in',
                disabled: installingKeys[k] === true, onClick: function () { onInstall(r); } },
                installingKeys[k] === true ? tt('installing') : (have ? tt('reinstall') : tt('confirm')))),
          ];
          return h('div', { className: 'dshsk-row', key: k }, kids);
        };

        const projectOptions = [{ value: '', label: tt('global'), title: tt('global') }].concat(
          projects.map(function (p) { return { value: p.path, label: p.title || baseName(p.path), title: p.path }; }));
        const projectPickOptions = [{ value: '', label: tt('chooseProject'), title: tt('chooseProject') }].concat(
          projects.map(function (p) { return { value: p.path, label: p.title || baseName(p.path), title: p.path }; }));
        const globalTargetPath = (boot && boot.globalRoot) ? String(boot.globalRoot) : tt('global');
        const projectTargetPath = pp ? (pp + '/.dsh/skills') : tt('pickProject');
        const targetSeg = h(SegmentedC, {
          id: 'dshsk-target',
          label: tt('installTo'),
          options: [
            { value: 'global', label: tt('toGlobal'), title: globalTargetPath },
            { value: 'project', label: tt('toProject'), title: projectTargetPath },
          ],
          value: target,
          onChange: function (v) { setTarget(v); },
        });
        const targetBar = (key) => h('div', { className: 'dshsk-bar', key: key },
          h('span', { className: 'dshsk-ctllabel' }, tt('installTo')),
          targetSeg,
          (target === 'project') ? h(Dropdown, { options: projectPickOptions, value: pp, onChange: onProject }) : null,
          (target === 'project' && pp === '') ? h('span', { className: 'dshsk-warn' }, tt('pickProject')) : null);
        // Tabs follow the tablist pattern: one tab stop for the group, arrows
        // move between tabs (and activate), Home/End jump to the ends, and each
        // tab names the panel it controls.
        const tabOrder = ['installed', 'find', 'github', 'import', 'builtin'];
        const tabId = (value) => 'dshsk-' + uid + '-tab-' + value;
        const tabPanelId = 'dshsk-' + uid + '-panel';
        const onTabKeyDown = function (e) {
          const current = tabOrder.indexOf(view);
          let next = current;
          if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = (current + 1) % tabOrder.length;
          else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = (current - 1 + tabOrder.length) % tabOrder.length;
          else if (e.key === 'Home') next = 0;
          else if (e.key === 'End') next = tabOrder.length - 1;
          else return;
          e.preventDefault();
          const target = tabOrder[next];
          if (typeof document !== 'undefined' && typeof document.getElementById === 'function') {
            const el = document.getElementById(tabId(target));
            if (el && typeof el.focus === 'function') el.focus();
          }
          changeView(target);
        };
        const tabButton = (value, label) => h('button', {
          key: value, id: tabId(value), type: 'button', role: 'tab',
          'aria-selected': view === value ? 'true' : 'false',
          'aria-controls': tabPanelId,
          tabIndex: view === value ? 0 : -1,
          className: view === value ? 'dshsk-tab dshsk-tab-on' : 'dshsk-tab',
          onClick: function () { changeView(value); },
          onKeyDown: onTabKeyDown,
        }, label);
        const tabs = h('div', { className: 'dshsk-tabs', key: 'tabs', role: 'tablist', 'aria-label': tt('title') },
          tabButton('installed', tt('tabInstalled') + ' (' + (all.length - builtInAll.length) + ')'
            + (updCount > 0 ? '  \u2022' + updCount : '')),
          tabButton('find', tt('tabFind')),
          tabButton('github', tt('tabGithub')),
          tabButton('import', tt('tabImport')),
          // Last, because it is reference rather than work: the three before it
          // change what you have.
          tabButton('builtin', tt('tabBuiltIn') + ' (' + builtInAll.length + ')'));

        const installedHead = [
          h('div', { className: 'dshsk-bar', key: 'bar' },
            h('span', { className: 'dshsk-sec' }, tt('installed')),
            h(Dropdown, { options: projectOptions, value: pp, onChange: onProject }),
            h(ButtonC, { variant: 'ghost', size: 'md', key: 'rf',
              onClick: function () { clearNote(); load(pp); }, disabled: busy }, tt('refresh')),
            tip('ck', tt('autoHint'), h(ButtonC, {
              variant: 'primary', size: 'md', onClick: onCheck, disabled: checking,
            }, checking ? tt('checking') : tt('checkUpdates'))),
            // The two facts that used to sit as a footer under the list. They
            // belong to the check button, so they ride with it: what the check
            // does as its tooltip, and when it last ran as a quiet label beside
            // it. Nothing is left below the list to stop it short of the bottom.
            tip('lc', tt('autoHint') + '  \u00b7  ' + tt('lastCheck') + ' ' + lastCheckText(),
              h('span', { className: 'dshsk-muted' },
                tt('lastCheck') + ' ' + lastCheckText()))),
          h('div', { className: 'dshsk-bar', key: 'fltb' },
            h(SearchBox, { className: 'dshsk-input', value: filter, placeholder: tt('filter'),
              'aria-label': tt('filter'),
              clearLabel: tt('clearSearch'), onChange: setFilter })),
        ];
        const installedBody = [
          (busy && shown.length === 0) ? h('div', { className: 'dshsk-muted', key: 'ld' }, tt('loading')) : null,
          (!busy && shown.length === 0)
            ? h('div', { className: 'dshsk-muted', key: 'no' },
                (all.length - builtInAll.length) === 0 ? tt('noSkills') : tt('none')) : null,
          shown.length > 0 ? h('div', { className: 'dshsk-list', key: 'list' }, shown.map(renderSkill)) : null,
          incomplete ? h('div', { className: 'dshsk-muted', key: 'inc' }, tt('discovering')) : null,
        ];
        const builtInHead = [
          h('div', { className: 'dshsk-bar', key: 'bar' },
            h('span', { className: 'dshsk-sec' }, tt('tabBuiltIn')),
            h('span', { className: 'dshsk-muted', key: 'hint' }, tt('builtInHint'))),
          h('div', { className: 'dshsk-bar', key: 'fltb' },
            h(SearchBox, { className: 'dshsk-input', value: bFilter, placeholder: tt('filter'),
              'aria-label': tt('filter'),
              clearLabel: tt('clearSearch'), onChange: setBFilter })),
        ];
        const builtInBody = [
          (busy && builtInShown.length === 0) ? h('div', { className: 'dshsk-muted', key: 'ld' }, tt('loading')) : null,
          (!busy && builtInShown.length === 0)
            ? h('div', { className: 'dshsk-muted', key: 'no' },
                builtInAll.length === 0 ? tt('builtInNone') : tt('none')) : null,
          builtInShown.length > 0 ? h('div', { className: 'dshsk-list', key: 'list' }, builtInShown.map(renderSkill)) : null,
        ];
        // "Install from a GitHub repository" has its own tab, separate from
        // skills.sh search. Reading only lists candidates; installing is the
        // second step and runs as the same kind of host job as any other install.
        const ghCandidates = (ghInfo && Array.isArray(ghInfo.candidates)) ? ghInfo.candidates : [];
        const ghRows = ghCandidates.map(function (c) {
          const key = ghKeyOf(ghInfo, c);
          const busy = ghBusy[key] === true;
          const picked = ghPick === c.rel;
          const confirming = ghConfirm === c.rel;
          const single = ghCandidates.length === 1;
          const choose = function () { if (!busy) { setGhPick(c.rel); setGhConfirm(null); } };
          return h('div', {
            className: 'dshsk-row',
            key: c.rel === '' ? '__root' : c.rel,
            onClick: function (e) {
              // Clicking anywhere on the row selects it, except a control that
              // has its own action.
              if (single || busy) return;
              const tag = e && e.target && e.target.tagName;
              if (tag === 'INPUT' || tag === 'BUTTON') return;
              choose();
            },
          }, [
            h('div', { className: 'dshsk-rowtext', key: 'txt' },
              h('span', { className: 'dshsk-top' },
                // Single-select semantics: the official Checkbox is the visual
                // control, and the handler only ever moves the selection here
                // (a checked candidate stays checked). A one-candidate answer
                // already selected itself, so it needs no control.
                single ? h('span', { className: 'dshsk-name' }, c.name)
                  : h(CheckboxC, {
                      className: 'dshsk-choice', checked: picked, label: c.name,
                      disabled: busy, onChange: function () { choose(); },
                    }),
                tagEl('p', 'neutral', c.rel === '' ? tt('ghRootPath') : c.rel)),
              c.description ? h('div', { className: 'dshsk-desc' }, c.description) : null,
              confirming ? h('div', { className: 'dshsk-muted' }, tt('ghLocal')) : null,
            ),
            (single || picked) ? h('div', { className: 'dshsk-bar', key: 'bar' }, confirming
              ? [
                h(ButtonC, {
                  variant: 'ghost', size: 'sm', className: 'dshsk-action-danger', key: 'ow', disabled: busy,
                  onClick: function () { onGithubInstall(c, true); },
                }, tt('ghOverwrite')),
                h(ButtonC, {
                  variant: 'ghost', size: 'sm', key: 'cx', disabled: busy,
                  onClick: function () { setGhConfirm(null); },
                }, tt('cancel')),
              ]
              : [
                h(ButtonC, {
                  variant: 'primary', size: 'sm', key: 'go', disabled: busy,
                  onClick: function () { onGithubInstall(c); },
                }, busy ? tt('installing') : tt('ghInstall')),
              ]) : null,
          ]);
        });
        const githubBlock = h('div', { className: 'dshsk-gh', key: 'gh' }, [
          h('div', { className: 'dshsk-sec', key: 't' }, tt('githubTitle')),
          h('div', { className: 'dshsk-bar', key: 'form' },
            h(InputC, {
              className: 'dshsk-input', value: ghUrl, placeholder: tt('ghUrl'),
              'aria-label': tt('ghUrl'),
              onChange: function (e) { onGithubUrl(e.target.value); },
              onKeyDown: function (e) {
                if (e.key === 'Enter' && !ghReading && ghUrl.trim() !== '') onGithubRead();
              },
            }),
            h(ButtonC, {
              variant: 'primary', size: 'md', key: 'go',
              disabled: ghReading || ghUrl.trim() === '', onClick: onGithubRead,
            }, ghReading ? tt('ghReading') : tt('ghRead'))),
          ghErr !== '' ? h('div', { className: 'dshsk-status dshsk-status-err', key: 'e' }, ghErr) : null,
          ghInfo !== null ? h('div', { className: 'dshsk-ghmeta', key: 'meta' }, [
            tagEl('s', 'neutral', String(ghInfo.source)),
            tagEl('r', 'neutral', (ghInfo.refKind === 'commit' ? 'commit '
              : (ghInfo.refKind === 'tag' ? 'tag ' : 'branch ')) + String(ghInfo.refName)),
            tagEl('m', ghInfo.follow ? 'neutral' : 'warning', ghInfo.follow ? tt('ghFollow') : tt('ghFixed')),
            ghCandidates.length > 1 ? h('span', { key: 'h' }, tt('ghPickHint')) : null,
          ]) : null,
        ]);
        const githubHead = [
          githubBlock,
          targetBar('ghTarget'),
        ];
        const githubBody = [
          ghInfo !== null && ghRows.length > 0
            ? h('div', { className: 'dshsk-list', key: 'list' }, ghRows) : null,
        ];
        const findHead = [
          h('div', { className: 'dshsk-bar', key: 'sb' },
            h(SearchBox, {
              className: 'dshsk-input', value: q, placeholder: tt('search'),
              'aria-label': tt('search'),
              clearLabel: tt('clearSearch'),
              onChange: setQ,
              onKeyDown: function (e) { if (e.key === 'Enter') onSearch(); },
            }),
            h(ButtonC, { variant: 'primary', size: 'md', key: 'go', onClick: onSearch,
              disabled: searching || q.trim().length < 2 }, searching ? tt('searching') : tt('search'))),
          targetBar('tt2'),
          serr ? h('div', { className: 'dshsk-status dshsk-status-err', key: 'se' }, serr) : null,
        ];
        const findBody = [
          res ? (res.length === 0
            ? h('div', { className: 'dshsk-muted', key: 'nm' }, tt('noMatch'))
            : h('div', { className: 'dshsk-list', key: 'rl' }, res.map(renderResult))) : null,
        ];
        const importHead = [
          h('div', { className: 'dshsk-sec', key: 'ti' }, tt('importTitle')),
          h('div', { className: 'dshsk-bar', key: 'src' },
            h(InputC, { className: 'dshsk-input', value: srcPath, placeholder: tt('srcPath'),
              'aria-label': tt('srcPath'),
              onChange: function (e) { setSrcPath(e.target.value); } }),
            h(ButtonC, { variant: 'ghost', size: 'md', key: 'br', onClick: onBrowse }, tt('pickDir'))),
          h('div', { className: 'dshsk-bar', key: 'mode' },
            h('span', { className: 'dshsk-ctllabel' }, tt('importMode')),
            h(SegmentedC, {
              id: 'dshsk-import-mode', label: tt('importMode'),
              options: [
                { value: 'link', label: tt('modeLink'), title: tt('linkHint') },
                { value: 'copy', label: tt('modeCopy'), title: tt('copyHint') },
              ],
              value: impMode, onChange: setImpMode,
            })),
          targetBar('tgt'),
          h('div', { className: 'dshsk-bar', key: 'go' },
            h(ButtonC, { variant: 'primary', size: 'md', onClick: onImport,
              disabled: importing || srcPath.trim().length === 0 },
              importing ? tt('importing') : tt('doImport'))),
          h('div', { className: 'dshsk-muted', key: 'hint' }, impMode === 'link' ? tt('linkHint') : tt('copyHint')),
          h('div', { className: 'dshsk-muted', key: 'nu' }, tt('importNoUpdate')),
        ];

        const currentHead = view === 'installed' ? installedHead
          : (view === 'find' ? findHead : (view === 'github' ? githubHead : (view === 'builtin' ? builtInHead : importHead)));
        const currentBody = view === 'installed' ? installedBody
          : (view === 'find' ? findBody : (view === 'github' ? githubBody : (view === 'builtin' ? builtInBody : [])));
        const errForView = view === 'installed' ? err : '';
        const noteForView = note !== null ? note.text : '';
        const statusText = errForView !== '' ? errForView : noteForView;
        const statusErr = errForView !== '' || noteForView.indexOf('FAILED') === 0;

        return h('div', { className: 'dshsk-wrap' },
          h('div', { className: 'dshsk-head' }, [
          inPage ? null : h('div', { className: 'dshsk-bar', key: 'title' }, h('span', { className: 'dshsk-sec' }, tt('title'))),
            tabs,
            h('div', {
              className: statusErr ? 'dshsk-status dshsk-status-err' : 'dshsk-status', key: 'st',
            }, statusText),
          ].concat(currentHead)),
          h('div', {
            className: 'dshsk-body', role: 'tabpanel',
            id: tabPanelId, 'aria-labelledby': tabId(view),
          }, currentBody));
      }

      return Panel;
    }

    /** Required client services: the slot registry, the locale, and the folder picker. */
    const inject = ['slots', 'locale', 'uiWorkspace'];

    /**
     * Client plugin body.
     * @param ctx - Client Cordis context.
     */
    function apply(ctx) {
      ctx.effect(() => {
        const tag = document.createElement('style');
        tag.dataset.plugin = 'dsh-skills-panel';
        tag.textContent = CSS;
        document.head.appendChild(tag);
        return () => { tag.remove(); };
      }, 'dsh-skills-panel: panel stylesheet');

      const locale = ctx.locale;
      const pickDict = (id) => (/^zh/i.test(String(id || '')) ? ZH : EN);
      const activeId = () => {
        try {
          const s = locale.getSnapshot();
          return String((s && s.active) || '');
        } catch (e) { return ''; }
      };

      let bound = null;
      try {
        let ids = [];
        try {
          const snap = locale.getSnapshot();
          ids = Array.isArray(snap && snap.locales) ? snap.locales.map((d) => String(d.id)) : [];
        } catch (e) { /* fall back to the known pair */ }
        if (ids.length === 0) ids = ['en', 'zh'];
        for (const id of ids) {
          const off = locale.register(NS, id, pickDict(id));
          // The dictionary registration outlives the row, so tie it to the fiber.
          if (typeof off === 'function') ctx.effect(() => off);
        }
        bound = typeof locale.bind === 'function' ? locale.bind(NS) : null;
      } catch (e) { bound = null; }

      const translate = (key) => {
        if (bound !== null) {
          try {
            const v = bound(key);
            if (typeof v === 'string' && v !== key && v.length > 0) return v;
          } catch (e) { /* fall through to the literal dictionary */ }
        }
        const d = pickDict(activeId());
        return d[key] || EN[key] || key;
      };

      // One shared update store per mounted plugin: the idle check publishes
      // into it and the panel subscribes, so opening settings never re-checks.
      let store = {};
      // When each scope was last answered by upstream, so the panel can say how
      // old its answer is instead of pretending it just looked.
      const checkedAt = {};
      const subs = [];
      const api = {
        get: () => store,
        checkedAt: (scopeKey) => checkedAt[scopeKey] || 0,
        publish: (scopeKey, updates, at) => {
          const next = Object.assign({}, store);
          next[scopeKey] = updates;
          store = next;
          if (typeof at === 'number' && at > 0) checkedAt[scopeKey] = at;
          for (const fn of subs.slice()) { try { fn(store); } catch (e) { /* subscriber fault */ } }
        },
        subscribe: (fn) => {
          subs.push(fn);
          return () => {
            const i = subs.indexOf(fn);
            if (i >= 0) subs.splice(i, 1);
          };
        },
      };

      const subscribeLocale = (fn) => {
        try {
          return locale.subscribe(fn);
        } catch (e) { return undefined; }
      };

      // One background sweep per page load, after the first paint. Deliberately
      // not an interval: the check costs one host round trip per installed skill.
      if (typeof setTimeout === 'function') {
        let alive = true;
        const timer = setTimeout(() => {
          if (!alive) return;
          hostCall('bootstrap', {}).then((b) => {
            if (!alive) return;
            const scopes = [''];
            if (b && Array.isArray(b.projects)) {
              for (const p of b.projects) { if (p && p.path) scopes.push(String(p.path)); }
            }
            let i = 0;
            const step = () => {
              if (!alive || i >= scopes.length) return;
              const sc = scopes[i];
              i += 1;
              // `reuse` lets the host answer from a check made in the last few
              // minutes. Reloading the page must not ask upstream again, and it
              // must never download anything at all.
              hostCall('check-updates', { projectPath: sc, reuse: true }).then((r) => {
                if (!alive) return;
                if (r && r.ok) api.publish(sc, r.updates || {}, r.checkedAt || 0);
                step();
              }, () => { if (alive) step(); });
            };
            step();
          }, () => {});
        }, IDLE_MS);
        ctx.effect(() => () => {
          alive = false;
          clearTimeout(timer);
        }, 'dsh-skills-panel: idle update check');
      }

      const Panel = createPanel(ctx, { translate, store: api, subscribeLocale });
      // Order 30: after 远程连接 (`remote-connection`, order 25) and before
      // 归档管理 (`archived-sessions`, order 40). 25 collided with remote
      // connection, so which of the two came first depended on registration
      // order; 30 puts Skills between the two platform sections every time.
      ctx.slots.inject('settings.section', () => ctx.slots.register(
        { name: 'settings.section', id: SECTION_ID, order: 30, label: () => translate('title') },
        Panel,
      ));

      // The navigation glyph, addressed by the same id. Without this entry the
      // shell paints its own fallback — the settings gear — beside our label.
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register(
        { name: 'settings.section.icon', id: SECTION_ID, order: 30, label: () => translate('title') },
        SectionIcon,
      ));

      // The same panel, as a full page in the main area, reached from a row in
      // the left sidebar's panel list. 0.3 pairs two slots by one id: the row is
      // `sidebar.panellist` with our id, the page is `main` keyed by the same
      // id, and the shell's click handler is what switches between them. The
      // toolbar, list, filters and dialogs are the settings section's own
      // component — only the frame around them differs.
      function SkillsPage() {
        return h('div', { className: 'dshsk-page' },
          h('div', { className: 'dshsk-pagehead' },
            h('h1', { className: 'dshsk-pagetitle' }, translate('title'))),
          h('div', { className: 'dshsk-pagebody' }, h(Panel, { inPage: true })));
      }

      ctx.slots.inject('main', () => ctx.slots.register(
        { name: 'main', key: SECTION_ID, locale: NS },
        SkillsPage,
      ));
      // Order 30: after 插件 (0), 自动化任务 (10) and the experimental forge
      // review (20); the platform's own "更多" menu sits after this list.
      // The row's icon is the same cap as the settings nav, in currentColor,
      // and the label is a thunk so the sidebar follows a locale change.
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register(
        { name: 'sidebar.panellist', id: SECTION_ID, order: 30, label: () => translate('title') },
        SectionIcon,
      ));
    }

    /**
     * One call into the host route.
     *
     * The route answers a JSON envelope and is same-origin, so the browser
     * attaches the platform's login cookie automatically. Transport faults and
     * failure envelopes are folded into the single `{ok:…}` shape the panel
     * speaks, so no caller has to tell them apart.
     *
     * @param method - endpoint name, matching a host-core method.
     * @param args - JSON payload.
     * @returns `{ok: true, …}` or `{ok: false, error}`.
     */
    function hostCall(method, args) {
      let pending;
      try {
        pending = fetch(CHANNEL + '/' + method, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(args || {}),
        });
      } catch (e) {
        return Promise.resolve({ ok: false, error: String(e && e.message ? e.message : e) });
      }
      return Promise.resolve(pending).then(
        (res) =>
          res.text().then(
            (raw) => {
              let env = null;
              if (raw !== '') {
                try { env = JSON.parse(raw); } catch (e) { env = null; }
              }
              if (env && env.ok) return env.value;
              if (env && env.error) {
                const msg = env.error.message || env.error.code || 'host call failed';
                return { ok: false, error: String(msg) };
              }
              // Not our envelope. The webserver answers a route that threw with
              // a bare 400, and its own admission refusals with a word of text,
              // so name the status, the reason when there is one, and the route
              // — enough to tell a platform change from a panel bug.
              const note = String(raw || '').trim().slice(0, 120);
              return {
                ok: false,
                error: 'HTTP ' + res.status + (note === '' ? '' : ' ' + note)
                  + ' from ' + CHANNEL + '/' + method
                  + (res.status === 400 && note === ''
                    ? ' (the host route threw before it could answer — check that the plugin matches this DSH version)'
                    : ''),
              };
            },
            () => ({ ok: false, error: 'could not read the host response for ' + method }),
          ),
        (e) => ({ ok: false, error: String(e && e.message ? e.message : e) }),
      );
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  },
});
