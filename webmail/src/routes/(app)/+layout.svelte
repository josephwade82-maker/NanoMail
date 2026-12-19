<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { page } from '$app/state';
  import { avatarHue, avatarStyle, formatBytes, initials } from '#lib/format';
  import { applyTheme, readStoredTheme, THEMES, type ThemeId } from '#lib/theme';
  import type { LayoutProps } from './$types';

  let { data, children }: LayoutProps = $props();

  let settingsOpen = $state(false);
  let settingsButton: HTMLButtonElement | undefined = $state();
  let settingsPanel: HTMLDivElement | undefined = $state();
  let theme = $state<ThemeId>('light');

  onMount(() => {
    theme = readStoredTheme();
  });

  $effect(() => {
    if (!settingsOpen) return;
    const root = document.documentElement;
    const body = document.body;
    const previousRootOverflow = root.style.overflow;
    const previousBodyOverflow = body.style.overflow;
    root.style.overflow = 'hidden';
    body.style.overflow = 'hidden';
    return () => {
      root.style.overflow = previousRootOverflow;
      body.style.overflow = previousBodyOverflow;
    };
  });

  function chooseTheme(id: ThemeId) {
    theme = id;
    applyTheme(id);
  }

  async function openSettings() {
    settingsOpen = true;
    await tick();
    const checked = settingsPanel?.querySelector<HTMLInputElement>(
      'input[name="nanomail-theme"]:checked'
    );
    const fallback = settingsPanel?.querySelector<HTMLElement>('.settings-close');
    (checked ?? fallback)?.focus();
  }

  async function closeSettings() {
    if (!settingsOpen) return;
    settingsOpen = false;
    await tick();
    settingsButton?.focus();
  }

  function toggleSettings() {
    if (settingsOpen) void closeSettings();
    else void openSettings();
  }

  function onWindowKeydown(event: KeyboardEvent) {
    if (!settingsOpen) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      void closeSettings();
      return;
    }
    if (event.key !== 'Tab' || !settingsPanel) return;
    const radios = Array.from(
      settingsPanel.querySelectorAll<HTMLInputElement>('input[name="nanomail-theme"]')
    );
    const checked = radios.find((radio) => radio.checked) ?? radios[0];
    const closeButton = settingsPanel.querySelector<HTMLButtonElement>('.settings-close');
    if (!checked || !closeButton) return;
    if (event.shiftKey && document.activeElement === closeButton) {
      event.preventDefault();
      checked.focus();
    } else if (!event.shiftKey && radios.includes(document.activeElement as HTMLInputElement)) {
      event.preventDefault();
      closeButton.focus();
    }
  }

  const path = $derived(page.url.pathname);
  const folder = $derived(
    path.startsWith('/mail/')
      ? page.url.searchParams.get('folder') || 'inbox'
      : path === '/inbox'
        ? 'inbox'
        : path === '/sent'
          ? 'sent'
          : path === '/junk'
            ? 'junk'
            : path === '/compose'
              ? 'compose'
              : path === '/lists'
                ? 'lists'
                : ''
  );
  const hue = $derived(avatarHue(data.user.login));
</script>

<svelte:window onkeydown={onWindowKeydown} />

<div class="shell">
  <aside
    class="sidebar"
    inert={settingsOpen}
    aria-hidden={settingsOpen ? 'true' : undefined}
  >
    <a class="sidebar-brand" href="/inbox">
      <span class="badge" aria-hidden="true">
        <svg width="19" height="19" viewBox="0 0 24 24" fill="none">
          <rect x="3" y="5" width="18" height="14" rx="3" stroke="currentColor" stroke-width="2.1" />
          <path d="M4 7.5l8 5.5 8-5.5" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </span>
      NanoMail
    </a>

    <a class="btn btn-compose btn-block" href="/compose">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
        <path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="2" stroke-linecap="round" />
      </svg>
      New message
    </a>

    <nav class="nav" aria-label="Mail folders">
      <a href="/inbox" class:active={folder === 'inbox'} aria-current={folder === 'inbox' ? 'page' : undefined}>
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M3 13l3-8h12l3 8v6a1 1 0 01-1 1H4a1 1 0 01-1-1v-6z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" />
          <path d="M3 13h5l1.5 2.5h5L16 13h5" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" />
        </svg>
        Inbox
      </a>
      <a href="/junk" class:active={folder === 'junk'} aria-current={folder === 'junk' ? 'page' : undefined}>
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 3l9 16H3L12 3z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" />
          <path d="M12 10v4M12 17h.01" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
        </svg>
        Junk
      </a>
      <a href="/sent" class:active={folder === 'sent'} aria-current={folder === 'sent' ? 'page' : undefined}>
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M21 3L10 14M21 3l-7 18-4-7-7-4 18-7z" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
        Sent
      </a>
      <a href="/lists" class:active={folder === 'lists'} aria-current={folder === 'lists' ? 'page' : undefined}>
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
        </svg>
        Sender lists
      </a>
    </nav>

    <div class="storage" class:storage-low={data.storage.lowSpace}>
      <div class="storage-head">
        <span>Mail storage</span>
        <span>{data.storage.percent}%</span>
      </div>
      <div class="storage-bar" role="progressbar" aria-label="Mail storage used" aria-valuenow={data.storage.percent} aria-valuemin="0" aria-valuemax="100">
        <span style:width={`${Math.max(1, data.storage.percent)}%`}></span>
      </div>
      <div class="storage-note">
        {formatBytes(data.storage.used)} used of {formatBytes(data.storage.total)}
      </div>
      {#if data.storage.lowSpace}
        <div class="storage-warning" role="alert">
          Low free space: {formatBytes(data.storage.free)} left. Delete old mail or make a backup.
        </div>
      {/if}
    </div>

    <div class="user-card">
      <span class="avatar" style={avatarStyle(hue)}>
        {#if data.user.avatar}
          <img src={data.user.avatar} alt="" referrerpolicy="no-referrer" />
        {:else}
          {initials(data.user.name)}
        {/if}
      </span>
      <span class="user-meta">
        <strong>{data.user.name}</strong>
        <span>{data.user.address}</span>
      </span>
      <button
        class="btn btn-ghost"
        type="button"
        title="Settings"
        aria-label="Settings"
        aria-expanded={settingsOpen}
        aria-controls="settings-panel"
        bind:this={settingsButton}
        onclick={toggleSettings}
      >
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="1.8" />
          <path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 11-4 0v-.09a1.65 1.65 0 00-1-1.51 1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06a1.65 1.65 0 00.33-1.82 1.65 1.65 0 00-1.51-1H3a2 2 0 110-4h.09a1.65 1.65 0 001.51-1 1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06a1.65 1.65 0 001.82.33h.01a1.65 1.65 0 001-1.51V3a2 2 0 114 0v.09a1.65 1.65 0 001 1.51h.01a1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06a1.65 1.65 0 00-.33 1.82v.01a1.65 1.65 0 001.51 1H21a2 2 0 110 4h-.09a1.65 1.65 0 00-1.51 1z" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </button>
      <form method="POST" action="/auth/logout">
        <button class="btn btn-ghost" type="submit" title="Sign out" aria-label="Sign out">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
      </form>
    </div>
  </aside>

  {#if settingsOpen}
    <button
      class="settings-backdrop"
      type="button"
      aria-label="Close settings"
      aria-hidden="true"
      tabindex="-1"
      onclick={() => void closeSettings()}
    ></button>
    <div
      class="settings-panel"
      id="settings-panel"
      role="dialog"
      aria-modal="true"
      aria-label="Settings"
      bind:this={settingsPanel}
    >
      <div class="settings-head">
        <div>
          <p class="settings-label">Settings</p>
          <h2>Theme</h2>
        </div>
        <button
          class="btn btn-ghost settings-close"
          type="button"
          aria-label="Close settings"
          onclick={() => void closeSettings()}>✕</button
        >
      </div>
      <p class="settings-note">Pick a look for NanoMail. Your choice is saved on this device.</p>
      <div class="theme-options" role="radiogroup" aria-label="Theme">
        {#each THEMES as option (option.id)}
          <label class="theme-option" class:selected={theme === option.id}>
            <input
              type="radio"
              name="nanomail-theme"
              value={option.id}
              checked={theme === option.id}
              onchange={() => chooseTheme(option.id)}
            />
            <span class="theme-swatch {option.id}" aria-hidden="true"></span>
            <span class="theme-option-text">
              <strong>{option.name}</strong>
              <small>{option.hint}</small>
            </span>
            {#if theme === option.id}<span class="menu-check">Current</span>{/if}
          </label>
        {/each}
      </div>
    </div>
  {/if}

  <div
    class="main"
    inert={settingsOpen}
    aria-hidden={settingsOpen ? 'true' : undefined}
  >
    {@render children()}
  </div>
</div>
