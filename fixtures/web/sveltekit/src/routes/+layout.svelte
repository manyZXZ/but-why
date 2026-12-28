<script>
  let { children } = $props();
</script>

<nav><a href="/">Home</a> <a href="/shop">Shop</a> <a href="/server">Server</a></nav>
<main>{@render children()}</main>
