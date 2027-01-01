declare module 'foliate-js/view.js' {
  export function makeBook(source: File | string | Blob): Promise<unknown>;

  export interface FoliateRect {
    left: number;
    top: number;
    width: number;
    height: number;
  }

  export interface FoliateTocItem {
    label?: string;
    href?: string;
    subitems?: FoliateTocItem[] | null;
  }

  export interface FoliateLocation {
    fraction?: number;
    cfi?: string;
    section?: { current: number; total: number };
    location?: { current: number; next: number; total: number };
    tocItem?: { label?: string; href?: string } | null;
    pageItem?: { label?: string } | null;
    range?: Range;
  }

  export interface FoliateRenderContents {
    index: number;
    overlayer?: {
      add: (
        key: string,
        range: Range | (() => Range),
        draw: (rects: FoliateRect[], opts?: { color?: string }) => SVGElement,
        options?: { color?: string },
      ) => void;
      remove: (key: string) => void;
    };
    doc?: Document;
  }

  export class View extends HTMLElement {
    book?: {
      toc?: FoliateTocItem[];
      sections: Array<{ id: string; linear?: string }>;
    };
    renderer: HTMLElement & {
      setStyles?: (styles: string | string[]) => void;
      next?: () => Promise<void>;
      prev?: () => Promise<void>;
      getContents: () => FoliateRenderContents[];
      setAttribute: (name: string, value: string) => void;
    };
    lastLocation?: FoliateLocation;
    open(book: File | Blob | string): Promise<void>;
    init(opts?: { lastLocation?: string | number | Record<string, unknown>; showTextStart?: boolean }): Promise<void>;
    close(): void;
    goTo(target: string | number | Record<string, unknown>): Promise<unknown>;
    goToFraction(fraction: number): Promise<void>;
    next(distance?: number): Promise<void>;
    prev(distance?: number): Promise<void>;
    addAnnotation(annotation: { value: string; color?: string; [key: string]: unknown }): Promise<unknown>;
    deleteAnnotation(annotation: { value: string; [key: string]: unknown }): Promise<unknown>;
    getCFI(index: number, range?: Range): string;
    resolveCFI(cfi: string): { index: number; anchor: (doc: Document) => Range | Element | null };
    getSectionFractions(): number[];
  }
}

declare module 'foliate-js/overlayer.js' {
  export class Overlayer {
    static highlight(
      rects: Array<{ left: number; top: number; width: number; height: number }>,
      options?: { color?: string },
    ): SVGElement;
    static underline(
      rects: Array<{ left: number; top: number; width: number; height: number }>,
      options?: { color?: string; width?: number },
    ): SVGElement;
    static outline(
      rects: Array<{ left: number; top: number; width: number; height: number }>,
      options?: { color?: string },
    ): SVGElement;
  }
}
