// Map half-open pixel bounds. Adjacent panels must round the same shared edge.
export function scaleRegion({x,y,width,height}, sourceWidth, sourceHeight, targetWidth, targetHeight) {
  function axis(start, size, source, target) {
    if (![start,size,source,target].every(Number.isSafeInteger) ||
        start < 0 || size <= 0 || target <= 0 || start > source - size ||
        !Number.isSafeInteger((start + size) * target)) {
      throw new RangeError('Invalid or unsafe map bounds');
    }
    const first = Math.round(start * target / source);
    const end = Math.round((start + size) * target / source);
    if (end <= first) throw new RangeError('Region smaller than one output pixel');
    return [first, end - first];
  }
  const [left,w] = axis(x,width,sourceWidth,targetWidth);
  const [top,h] = axis(y,height,sourceHeight,targetHeight);
  return {x:left, y:top, width:w, height:h};
}
