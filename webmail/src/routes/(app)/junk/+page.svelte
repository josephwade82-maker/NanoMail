<script lang="ts">
  import MailList from '#lib/components/MailList.svelte';
  import type { PageProps } from './$types';

  let { data, form }: PageProps = $props();
</script>

<svelte:head>
  <title>Junk · NanoMail</title>
</svelte:head>

<header class="topbar">
  <div class="topbar-title">
    <h1>Junk</h1>
    <span class="count">
      {data.total} {data.total === 1 ? 'message' : 'messages'}
    </span>
    {#if data.unread}
      <span class="count count-unread">{data.unread} unread</span>
    {/if}
  </div>
  <a class="btn btn-primary" href="/compose">New message</a>
</header>

<div class="content">
  {#if form?.error}
    <p class="alert alert-error" style="margin-bottom: 14px">{form.error}</p>
  {/if}
  <p class="muted list-intro">
    Messages that look like spam are kept here. Open one and choose Not spam to move it back to your inbox.
  </p>
  <MailList
    messages={data.messages}
    folder="junk"
    emptyTitle="No junk mail"
    emptyText="Messages marked as spam will appear here."
    page={data.page}
    total={data.total}
    totalPages={data.totalPages}
    snapshot={data.snapshot}
    olderMarker={data.olderMarker}
    newerMarker={data.newerMarker}
    rangeStart={data.rangeStart}
    rangeEnd={data.rangeEnd}
  />
</div>
