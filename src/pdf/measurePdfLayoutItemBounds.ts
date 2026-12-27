import type { PdfLayoutItem } from './pdfLayout.ts';

export const measurePdfLayoutItemBounds = (item: PdfLayoutItem) => {
	const dx = Math.cos(item.rotation) * item.width;
	const dy = Math.sin(item.rotation) * item.width;
	const normalX = -Math.sin(item.rotation) * item.height;
	const normalY = Math.cos(item.rotation) * item.height;
	const xs = [item.x, item.x + dx, item.x + normalX, item.x + dx + normalX];
	const ys = [item.y, item.y + dy, item.y + normalY, item.y + dy + normalY];
	return {
		left: Math.min(...xs),
		right: Math.max(...xs),
		top: Math.max(...ys),
		bottom: Math.min(...ys),
	};
};
