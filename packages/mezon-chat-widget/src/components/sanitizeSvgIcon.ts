const iconElements = new Set([
   'svg', 'g', 'defs', 'symbol', 'use', 'a', 'image', 'style', 'title', 'desc',
   'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
   'text', 'tspan', 'textPath', 'clipPath', 'mask', 'pattern', 'marker',
   'linearGradient', 'radialGradient', 'stop', 'filter', 'feBlend',
   'feColorMatrix', 'feComponentTransfer', 'feComposite', 'feConvolveMatrix',
   'feDiffuseLighting', 'feDisplacementMap', 'feDistantLight', 'feDropShadow',
   'feFlood', 'feFuncA', 'feFuncB', 'feFuncG', 'feFuncR', 'feGaussianBlur',
   'feImage', 'feMerge', 'feMergeNode', 'feMorphology', 'feOffset',
   'fePointLight', 'feSpecularLighting', 'feSpotLight', 'feTile', 'feTurbulence',
]);

export function sanitizeSvgIcon(icon: string): SVGSVGElement | null {
   const doc = new DOMParser().parseFromString(icon, 'text/html');
   const svg = doc.querySelector('svg');
   if (!(svg instanceof SVGSVGElement)) return null;

   for (const element of [svg, ...svg.querySelectorAll('*')]) {
      if (!(element instanceof SVGElement) || !iconElements.has(element.localName)) {
         element.remove();
         continue;
      }
      for (const attr of [...element.attributes]) {
         const isHref = /(^|:)href$/i.test(attr.name);
         if (
            /(^|:)on/i.test(attr.name) ||
            attr.name === 'xml:base' ||
            (isHref && element.localName !== 'image' && !/^#\S+$/.test(attr.value))
         ) {
            element.removeAttributeNode(attr);
         }
      }
   }
   return svg;
}
