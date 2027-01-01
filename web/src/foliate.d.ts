declare module 'foliate-js/epub.js' {
  export function makeBook(source: File | string | Blob): Promise<unknown>;
}

declare module 'foliate-js/overlayer.js' {
  export class Overlayer {
    constructor(rects?: Array<{ left: number; top: number; right: number; bottom: number }>);
    add(rect: { left: number; top: number; right: number; bottom: number }): void;
    remove(rect: { left: number; top: number; right: number; bottom: number }): void;
  }
}
