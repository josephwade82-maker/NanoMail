<script lang="ts">
  import {
    avatarHue,
    formatBytes,
    formatDate,
    initials,
    senderAddress,
    senderName
  } from '#lib/format';
  import { withBlockedRemoteImages } from '#lib/html';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();

  const message = $derived(data.message);
  const folder = $derived(data.folder);
  const hue = $derived(avatarHue(message.from));
  const fromName = $derived(senderName(message.from));
  const fromAddr = $derived(senderAddress(message.from));
  const replyHref = $derived(
    `/compose?to=${encodeURIComponent(fromAddr)}&subject=${encodeURIComponent('Re: ' + message.subject)}`
  );
  const backHref = $derived(folder === 'sent' ? '/sent' : folder === 'junk' ? '/junk' : '/inbox');
  const backLabel = $derived(folder === 'sent' ? 'Sent' : folder === 'junk' ? 'Junk' : 'Inbox');
  const viewKey = $derived(`${folder}:${message.id}`);
  let imagesShownFor = $state<string | null>(null);
  const imagesShown = $derived(imagesShownFor === viewKey);
  const blockedHtmlBody = $derived(
    message.htmlBody ? withBlockedRemoteImages(message.htmlBody) : ''
  );

  const listOptions = [
    { value: 'blacklist', label: 'Blacklist', hint: 'Future mail from this sender goes to Junk.' },
    {
      value: 'greylist',
      label: 'Greylist',
      hint: 'Future mail is delayed 5 minutes on first contact.'
    },
    {
      value: 'whitelist',
      label: 'Whitelist',
      hint: 'Future mail gets a lower score, but spam checks still run.'
    }
  ] as const;

  function confirmDelete(event: SubmitEvent) {
    if (!window.confirm('Delete this message permanently?')) event.preventDefault();
  }
</script>

<svelte:head>
  <title>{message.subject} · NanoMail</title>
</svelte:head>

<header class="topbar">
  <a class="back" href={backHref} style="margin: 0">← Back to {backLabel}</a>
  <div class="message-actions">
    <details class="menu">
      <summary class="btn" aria-label="Sender list menu">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <path
            d="M12 3l7 3v5c0 4.4-2.9 8.3-7 10-4.1-1.7-7-5.6-7-10V6l7-3z"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linejoin="round"
          />
          <path
            d="M9 12l2 2 4-4"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
        Sender
        {#if data.senderList}<span class="menu-dot {data.senderList}"></span>{/if}
      </summary>
      <div class="menu-panel">
        <p class="menu-title">Sender lists</p>
        {#if data.sender}
          <p class="menu-address">{data.sender}</p>
          <p class="menu-note">Applies to future mail from this address.</p>
          {#each listOptions as option (option.value)}
            <form method="POST" action="?/senderList">
              <input type="hidden" name="address" value={data.sender} />
              <input type="hidden" name="folder" value={folder} />
              <input type="hidden" name="list" value={option.value} />
              <button class="menu-item" type="submit" disabled={data.senderList === option.value}>
                <span class="menu-dot {option.value}"></span>
                <span>
                  <strong>{option.label}</strong>
                  <small>{option.hint}</small>
                </span>
                {#if data.senderList === option.value}<span class="menu-check">Current</span>{/if}
              </button>
            </form>
          {/each}
          {#if data.senderList}
            <form method="POST" action="?/senderList">
              <input type="hidden" name="address" value={data.sender} />
              <input type="hidden" name="folder" value={folder} />
              <input type="hidden" name="list" value="none" />
              <button class="menu-item menu-item-remove" type="submit">
                Remove from {data.senderList}
              </button>
            </form>
          {/if}
        {:else}
          <p class="menu-note">This message has no valid sender address.</p>
        {/if}
      </div>
    </details>
    <a class="btn" href={replyHref}>Reply</a>
    {#if folder === 'inbox'}
      <form method="POST" action={`?/reportSpam&folder=${folder}`}>
        <input type="hidden" name="folder" value={folder} />
        <button class="btn" type="submit">Report spam</button>
      </form>
    {:else if folder === 'junk'}
      <form method="POST" action={`?/notSpam&folder=${folder}`}>
        <input type="hidden" name="folder" value={folder} />
        <button class="btn" type="submit">Not spam</button>
      </form>
      <form method="POST" action="?/moveToInbox">
        <input type="hidden" name="folder" value={folder} />
        <button class="btn" type="submit">Move to Inbox</button>
      </form>
    {/if}
    <form method="POST" action="?/delete" onsubmit={confirmDelete}>
      <input type="hidden" name="folder" value={folder} />
      <button class="btn btn-danger" type="submit">Delete</button>
    </form>
  </div>
</header>

<div class="content">
  {#if data.notice}
    <p class="alert alert-ok" style="margin-bottom: 14px">{data.notice}</p>
  {/if}
  {#if form?.error}
    <p class="alert alert-error" style="margin-bottom: 14px">{form.error}</p>
  {/if}
  {#if folder === 'junk'}
    <p class="alert alert-warn" style="margin-bottom: 14px">RSPAMD flagged this message as spam. It was delivered to Junk. If this message is not spam, select Not spam to train RSPAMD and move it to Inbox.</p>
  {/if}
  <article class="message">
    <div class="message-head">
      <h1 class="message-title">{message.subject}</h1>
      <div class="message-meta">
        <span
          class="avatar"
          style:background={`linear-gradient(135deg, hsl(${hue} 55% 45%), hsl(${(hue + 45) % 360} 55% 38%))`}
        >
          {initials(fromName)}
        </span>
        <div class="who">
          <strong>
            {fromName}
            {#if data.senderList}<span class="list-badge {data.senderList}">{data.senderList}</span>{/if}
          </strong>
          <span>{message.from}</span>
          <span>To: {message.to || 'undisclosed recipients'}{message.cc ? ` · Cc: ${message.cc}` : ''}</span>
        </div>
        <span class="row-date">{formatDate(message.date)}</span>
      </div>
    </div>

    <div class="message-body">
      {#if message.htmlBody}
        <div class="remote-images-bar">
          <span>
            {imagesShown
              ? 'Remote images are shown for this message.'
              : 'Remote images are blocked to protect your privacy.'}
          </span>
          <button
            class="btn btn-small"
            type="button"
            onclick={() => (imagesShownFor = imagesShown ? null : viewKey)}
          >
            {imagesShown ? 'Block remote images' : 'Show remote images'}
          </button>
        </div>
        <iframe
          class="mail-html"
          sandbox=""
          referrerpolicy="no-referrer"
          srcdoc={imagesShown ? message.htmlBody : blockedHtmlBody}
          title="Message content"
        ></iframe>
      {:else if message.textBody}
        <pre class="mail-text">{message.textBody}</pre>
      {:else}
        <p class="muted">This message has no text content.</p>
      {/if}
    </div>

    {#if message.attachments.length > 0}
      <div class="attachments">
        {#each message.attachments as attachment (attachment.index)}
          <a
            class="chip"
            href={`/api/attachment/${encodeURIComponent(message.id)}?folder=${folder}&index=${attachment.index}`}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M21.4 11.05l-9.19 9.19a5 5 0 01-7.07-7.07l9.19-9.19a3.5 3.5 0 014.95 4.95l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            {attachment.filename}
            <span class="muted">({formatBytes(attachment.size)})</span>
          </a>
        {/each}
      </div>
    {/if}
  </article>
</div>
