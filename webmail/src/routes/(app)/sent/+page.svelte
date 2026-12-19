<script lang="ts">
  import MailList from '#lib/components/MailList.svelte';
  import type { PageProps } from './$types';

  let { data }: PageProps = $props();
</script>

<svelte:head>
  <title>Sent · NanoMail</title>
</svelte:head>

<header class="topbar">
  <div class="topbar-title">
    <h1>Sent</h1>
    <span class="count">
      {data.total} {data.total === 1 ? 'message' : 'messages'}
    </span>
  </div>
  <a class="btn btn-primary" href="/compose">New message</a>
</header>

<div class="content">
  <MailList
    messages={data.messages}
    folder="sent"
    emptyTitle="Nothing sent yet"
    emptyText="Messages you send from this webmail will be saved here."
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
