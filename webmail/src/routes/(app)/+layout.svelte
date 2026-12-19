<script lang="ts">
  import { page } from '$app/state';
  import { avatarHue, formatBytes, initials } from '#lib/format';
  import type { LayoutProps } from './$types';

  let { data, children }: LayoutProps = $props();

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
  const avatarStyle = $derived(
    `background: linear-gradient(135deg, hsl(${hue} 55% 45%), hsl(${(hue + 45) % 360} 55% 38%))`
  );
</script>

<div class="shell">
  <aside class="sidebar">
    <a class="sidebar-brand" href="/inbox" style="color: inherit; text-decoration: none">
      <span class="badge" aria-hidden="true">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
          <rect x="3" y="5" width="18" height="14" rx="3" stroke="currentColor" stroke-width="2.2" />
          <path d="M4 7.5l8 5.5 8-5.5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </span>
      NanoMail
    </a>

    <a class="btn btn-primary btn-block" href="/compose">New message</a>

    <nav class="nav" aria-label="Mail folders">
      <a href="/inbox" class:active={folder === 'inbox'}>
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M3 13l3-8h12l3 8v6a1 1 0 01-1 1H4a1 1 0 01-1-1v-6z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" />
          <path d="M3 13h5l1.5 2.5h5L16 13h5" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" />
        </svg>
        Inbox
      </a>
      <a href="/junk" class:active={folder === 'junk'}>
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 3l9 16H3L12 3z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" />
          <path d="M12 10v4M12 17h.01" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
        </svg>
        Junk
      </a>
      <a href="/sent" class:active={folder === 'sent'}>
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M21 3L10 14M21 3l-7 18-4-7-7-4 18-7z" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
        Sent
      </a>
      <a href="/compose" class:active={folder === 'compose'}>
        <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path d="M12 20h9M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4L16.5 3.5z" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
        Compose
      </a>
      <a href="/lists" class:active={folder === 'lists'}>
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
      <div class="storage-bar" role="progressbar" aria-valuenow={data.storage.percent} aria-valuemin="0" aria-valuemax="100">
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
      <span class="avatar" style={avatarStyle}>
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
      <form method="POST" action="/auth/logout">
        <button class="btn btn-ghost" type="submit" title="Sign out" aria-label="Sign out">
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4M16 17l5-5-5-5M21 12H9" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        </button>
      </form>
    </div>
  </aside>

  <div class="main">
    {@render children()}
  </div>
</div>
