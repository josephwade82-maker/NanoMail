<script lang="ts">
  import type { MailFolder, MailSummary } from '$lib/types';
  import { avatarHue, initials, senderName, shortDate } from '$lib/format';

  interface Props {
    messages: MailSummary[];
    folder: MailFolder;
    emptyTitle: string;
    emptyText: string;
  }

  let { messages, folder, emptyTitle, emptyText }: Props = $props();
</script>

{#if messages.length === 0}
  <div class="empty">
    <strong>{emptyTitle}</strong>
    {emptyText}
  </div>
{:else}
  <div class="list">
    {#each messages as m (m.id)}
      {@const hue = avatarHue(m.from)}
      <div class="row" class:unread={m.unread}>
        <a
          class="row-link"
          href={`/mail/${encodeURIComponent(m.id)}?folder=${folder}`}
        >
          <span
            class="avatar"
            style:background={`linear-gradient(135deg, hsl(${hue} 55% 45%), hsl(${(hue + 45) % 360} 55% 38%))`}
          >
            {initials(senderName(m.from))}
          </span>
          <span class="row-mid">
            <span class="row-line">
              <span class="dot" aria-hidden="true"></span>
              <span class="row-from">{senderName(m.from)}</span>
              <span class="row-subject">{m.subject}</span>
            </span>
            <span class="row-snippet">{m.snippet || 'No text content'}</span>
          </span>
          <span class="row-date">{shortDate(m.date)}</span>
        </a>
        {#if folder === 'junk'}
          <form class="row-action" method="POST" action="/junk?/moveToInbox">
            <input type="hidden" name="id" value={m.id} />
            <button class="btn btn-small" type="submit">Move to Inbox</button>
          </form>
        {/if}
      </div>
    {/each}
  </div>
{/if}
