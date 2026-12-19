<script lang="ts">
  import MailList from '#lib/components/MailList.svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
</script>

<svelte:head>
  <title>Inbox · NanoMail</title>
</svelte:head>

<header class="topbar">
  <div class="topbar-title">
    <h1>Inbox</h1>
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
  <MailList
    messages={data.messages}
    folder="inbox"
    emptyTitle="Your inbox is quiet"
    emptyText="New messages will appear here when they arrive."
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
