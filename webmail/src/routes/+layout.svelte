<script lang="ts">
  import { onMount } from 'svelte';
  import { applyTheme, readStoredTheme } from '#lib/theme';
  import '../app.css';

  let { children } = $props();

  onMount(() => applyTheme(readStoredTheme()));
</script>

{@render children()}
