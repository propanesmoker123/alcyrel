/** Animate only the control the listener pressed, including keyboard activation. */
export function animateHeart(button: HTMLButtonElement) {
  if (document.documentElement.hasAttribute('data-low-power') || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
  const icon = button.querySelector('svg')
  if (!icon?.animate) return
  icon.animate(
    [1, 0.86, 1.16, 0.97, 1].map(scale => ({ transform: `scale(${scale})` })),
    { duration: 280, easing: 'ease-out' },
  )
}
