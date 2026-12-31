import { Injectable, inject, signal } from '@angular/core';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import {
  IPositionFlag,
  IZsChangeset,
  IZsChangesetConfig,
  IZsGlobalSearchConfig,
  IZsJournalFilter,
  IZsJournalMessageEditConfig,
  IZsMapDisplayState,
  IZsMapPrintExtent,
  IZsMapPrintState,
  IZsMapSymbolDrawElementParams,
  IZsMapTextDrawElementParams,
  MapLayer,
  PaperDimensions,
  PermissionType,
  Sign,
  WmsSource,
  ZsMapDisplayMode,
  ZsMapDrawElementParams,
  ZsMapDrawElementState,
  ZsMapDrawElementStateType,
  ZsMapElementToDraw,
  ZsMapLayerState,
  ZsMapLayerStateType,
  ZsMapPolygonDrawElementState,
  ZsMapState,
  ZsMapStateSource,
  defineDefaultValuesForSignature,
  getDefaultZsMapState,
} from '@zskarte/types';
import { Patch, applyPatches, produce } from 'immer';
import { isEqual } from 'lodash';
import { Feature } from 'ol';
import { Coordinate } from 'ol/coordinate';
import { Geometry, SimpleGeometry } from 'ol/geom';
import { getPointResolution, transform } from 'ol/proj';
import { BehaviorSubject, Observable, Subject, combineLatest, lastValueFrom, merge } from 'rxjs';
import { debounceTime, distinctUntilChanged, filter, map, takeUntil, takeWhile } from 'rxjs/operators';
import { v4 as uuidv4 } from 'uuid';
import { addOrRemoveInArray, areArraysEqual, toggleInArray } from '../helper/array';
import { DrawElementHelper } from '../helper/draw-element-helper';
import { coordinatesProjection, mercatorProjection } from '../helper/projections';
import { ZsMapBaseDrawElement } from '../map-renderer/elements/base/base-draw-element';
import { ZsMapBaseLayer } from '../map-renderer/layers/base-layer';
import { ZsMapDrawLayer } from '../map-renderer/layers/draw-layer';
import { Signs } from '../map-renderer/signs';
import { SelectSignDialog } from '../select-sign-dialog/select-sign-dialog.component';
import {
  DEFAULT_COORDINATES,
  DEFAULT_DPI,
  DEFAULT_ZOOM,
  INCHES_PER_METER,
  LOG2_ZOOM_0_RESOLUTION,
  MAX_DRAW_ELEMENTS_GUEST,
} from '../session/default-map-values';
import { OperationService } from '../session/operations/operation.service';
import { SessionService } from '../session/session.service';
import { SyncService } from '../sync/sync.service';
import { TextDialogComponent } from '../text-dialog/text-dialog.component';
import { I18NService } from './i18n.service';
import { zsMapStateMigration } from '@zskarte/common';
import { JournalService } from '../journal/journal.service';
import { Sort } from '@angular/material/sort';
import { NavigationEnd, Router } from '@angular/router';
import { Location } from '@angular/common';
import { Extent } from 'ol/extent';
import { ChangesetService } from '../changeset/changeset.service';

type VIEW_NAMES = 'map' | 'journal';

@Injectable({
  providedIn: 'root',
})
export class ZsMapStateService {
  i18n = inject(I18NService);
  private dialog = inject(MatDialog);
  private _sync = inject(SyncService);
  private _session = inject(SessionService);
  private _snackBar = inject(MatSnackBar);
  private _operationService = inject(OperationService);
  private _journal = inject(JournalService);
  private _router = inject(Router);
  private _location = inject(Location);
  private _changeset = inject(ChangesetService);

  private _map = new BehaviorSubject<ZsMapState>(getDefaultZsMapState());
  private _mapHistoryDate = new BehaviorSubject<Date | null | undefined>(undefined);
  private _mapPatches = new BehaviorSubject<Patch[]>([]);
  private _mapInversePatches = new BehaviorSubject<Patch[]>([]);
  private _undoStackPointer = new BehaviorSubject<number>(0);

  private _display = new BehaviorSubject<IZsMapDisplayState>(this._getDefaultDisplayState());
  private _displayPatches = new BehaviorSubject<Patch[]>([]);
  private _displayInversePatches = new BehaviorSubject<Patch[]>([]);

  private _print = new BehaviorSubject<IZsMapPrintState>(ZsMapStateService._getDefaultIZsMapPrintState());

  private _cursor = new BehaviorSubject<Coordinate>([0, 0]);

  private _layerCache: Record<string, ZsMapBaseLayer> = {};
  private _drawElementCache: Record<string, ZsMapBaseDrawElement> = {};
  private _elementToDraw = new BehaviorSubject<ZsMapElementToDraw | undefined>(undefined);
  private _selectedFeature = new BehaviorSubject<string | undefined>(undefined);
  private _hideSelectedFeature = new BehaviorSubject<boolean>(false);
  private _recentlyUsedElement = new BehaviorSubject<ZsMapDrawElementState[]>([]);

  private _mergeMode = new BehaviorSubject<boolean>(false);
  private _drawHoleMode = new BehaviorSubject<boolean>(false);
  private _currentMapCenter: BehaviorSubject<number[]> | undefined;
  private _globalWmsSources = new BehaviorSubject<WmsSource[]>([]);
  private _globalMapLayers = new BehaviorSubject<MapLayer[]>([]);
  private _activeView = new BehaviorSubject<VIEW_NAMES>('map');
  private _searchResultFeatures = new BehaviorSubject<Feature<Geometry>[]>([]);
  private _journalAddressPreview = new BehaviorSubject<boolean>(false);
  public urlFragment = signal<string | null>(null);

  constructor() {
    const _session = this._session;
    const _operationService = this._operationService;

    const _changeOperationId = new Subject<void>();
    _session.observeOperationId().subscribe((operationId) => {
      _changeOperationId.next();
      if (operationId?.startsWith('local-')) {
        this.observeMapState()
          .pipe(debounceTime(250), takeUntil(_changeOperationId))
          .subscribe((mapState) => {
            if (!this.isHistoryMode() && mapState && mapState.layers) {
              if (coordinatesProjection && mercatorProjection) {
                mapState = {
                  ...mapState,
                  center: transform(this._display.value.mapCenter, mercatorProjection, coordinatesProjection),
                };
              }
              _operationService.updateLocalMapState(mapState);
            }
          });
      }
    });
    this._router.events
      .pipe(
        filter((event): event is NavigationEnd => event instanceof NavigationEnd),
        map((event) => {
          const urlTree = this._router.parseUrl(event.urlAfterRedirects);
          return urlTree.fragment;
        }),
        distinctUntilChanged((x, y) => x === y),
      )
      .subscribe((fragment) => {
        this.urlFragment.set(fragment);
      });
  }

  private _getDefaultDisplayState(mapState?: ZsMapState): IZsMapDisplayState {
    const state: IZsMapDisplayState = {
      version: 1,
      mapOpacity: 1,
      displayMode: ZsMapDisplayMode.DRAW,
      expertView: false,
      positionFlag: { coordinates: DEFAULT_COORDINATES, isVisible: false },
      mapCenter: DEFAULT_COORDINATES,
      mapZoom: DEFAULT_ZOOM,
      mapExtent: [...DEFAULT_COORDINATES, ...DEFAULT_COORDINATES],
      dpi: DEFAULT_DPI,
      activeLayer: undefined,
      showMyLocation: false,
      source: ZsMapStateSource.OPEN_STREET_MAP,
      layerOpacity: {},
      layerVisibility: {},
      layerOrder: [],
      elementVisibility: {},
      elementOpacity: {},
      layers: [],
      wmsSources: [],
      hiddenSymbols: [],
      hiddenFeatureTypes: [],
      highlightedFeature: [],
      enableClustering: false,
      showNames: true,
      globalSymbolScale: 1.25,
      journalSort: { active: 'messageNumber', direction: 'desc' },
      journalFilter: {
        department: '',
        triageFilter: false,
        outgoingFilter: false,
        decisionFilter: false,
        keyMessageFilter: false,
        eingangFilter: false,
      },
      searchConfig: {
        filterMapSection: false,
        filterByDistance: false,
        maxDistance: 20_000,
        filterByArea: false,
        area: null,
        sortedByDistance: false,
        distanceReferenceCoordinate: null,
      },
      journalMessageEditConfig: {
        showMap: false,
        showAllAddresses: false,
        showLinkedText: true,
      },
      changesetConfig: {
        applyOnExpertViewOnly: true,
        hiddenMode: false,
        automerge: true,
        conflictTakeOur: true,
      },
    };
    if (!mapState) {
      mapState = this._map.value;
    }
    if (mapState?.layers) {
      for (const layerId of Object.keys(mapState?.layers || {})) {
        if (layerId) {
          if (!state.activeLayer) {
            state.activeLayer = layerId;
          }
          state.layerOrder.push(layerId);
          state.layerVisibility[layerId] = true;
          state.layerOpacity[layerId] = 1;
        }
      }
    }
    return state;
  }

  private static _getDefaultIZsMapPrintState(): IZsMapPrintState {
    return {
      printView: false,
      format: 'A4',
      orientation: 'landscape',
      printMargin: 10,
      dpi: 150,
      scale: undefined,
      autoScaleVal: 10,
      printScale: true,
      emptyMap: false,
      qrCode: true,
      shareLink: false,
      sharePermission: PermissionType.READ,
      dimensions: PaperDimensions['A4'].map((s) => s - 15 * 2) as [number, number],
      generateCallback: undefined,
      tileEventCallback: undefined,
    };
  }

  public copySymbol(symbolId: number, layer?: string) {
    if (layer) {
      this._elementToDraw.next({ type: ZsMapDrawElementStateType.SYMBOL, layer, symbolId });
    }
  }

  public drawSignatureAtCoordinate(coordinates: number[]) {
    const layer = this._display.value.activeLayer;
    if (layer) {
      const dialogRef = this.dialog.open(SelectSignDialog);
      dialogRef.afterClosed().subscribe((result: Sign) => {
        if (result) {
          if (result.type === 'Point') {
            const element: ZsMapDrawElementState = {
              layer,
              coordinates,
              type: ZsMapDrawElementStateType.SYMBOL,
              symbolId: result.id,
            };
            this.addDrawElement(element);
            this.updatePositionFlag({ isVisible: false, coordinates: [0, 0] });
          } else {
            this._snackBar.open(this.i18n.get('addSignatureManually'), this.i18n.get('ok'), { duration: 5000 });
            this._elementToDraw.next({ type: ZsMapDrawElementStateType.SYMBOL, layer, symbolId: result.id });
          }
        }
      });
    }
  }

  // drawing
  public async drawElement(params: ZsMapDrawElementParams): Promise<void> {
    // skipcq: JS-0047
    switch (params.type) {
      case ZsMapDrawElementStateType.SYMBOL:
        if (!(params as IZsMapSymbolDrawElementParams).symbolId) {
          const dialogRef = this.dialog.open(SelectSignDialog);
          const result: Sign = await lastValueFrom(dialogRef.afterClosed());
          (params as IZsMapSymbolDrawElementParams).symbolId = result.id as number;
        }
        break;
      case ZsMapDrawElementStateType.TEXT:
        if (!(params as IZsMapTextDrawElementParams).text) {
          const dialogRef = this.dialog.open(TextDialogComponent, {
            maxWidth: '80vw',
            maxHeight: '70vh',
          });
          (params as IZsMapTextDrawElementParams).text = await lastValueFrom(dialogRef.afterClosed());
        }
        break;
    }
    this._elementToDraw.next(params);
  }

  public cancelDrawing(): void {
    this._elementToDraw.next(undefined);
  }

  public observeElementToDraw(): Observable<ZsMapElementToDraw | undefined> {
    return this._elementToDraw.asObservable();
  }

  public setMapState(newState?: ZsMapState, mapHistoryDate: Date | null | undefined = undefined): void {
    newState = zsMapStateMigration(newState);

    const cached = Object.keys(this._layerCache);
    for (const c of cached) {
      if (!newState?.layers?.[c]) {
        this._layerCache[c].unsubscribe();
        delete this._layerCache[c];
      }
    }
    if (this._drawElementCache) {
      for (const key in this._drawElementCache) {
        if (!newState?.drawElements?.[key]) {
          this._drawElementCache[key].unsubscribe();
        }
      }
    }
    this._drawElementCache = {};
    this.updateMapState(() => {
      return newState || getDefaultZsMapState();
    }, true);
    this._mapHistoryDate.next(mapHistoryDate);
  }

  public setDisplayState(newState?: IZsMapDisplayState): void {
    this.updateDisplayState(() => {
      if (!newState) {
        return this._getDefaultDisplayState();
      }
      const defaults = this._getDefaultDisplayState();
      return {
        ...defaults,
        ...newState,
        layerVisibility: newState.layerVisibility ?? defaults.layerVisibility,
        layerOpacity: newState.layerOpacity ?? defaults.layerOpacity,
        layerOrder: newState.layerOrder ?? defaults.layerOrder,
        elementVisibility: newState.elementVisibility ?? defaults.elementVisibility,
        elementOpacity: newState.elementOpacity ?? defaults.elementOpacity,
        layers: newState.layers ?? defaults.layers,
        wmsSources: newState.wmsSources ?? defaults.wmsSources,
        journalFilter: { ...defaults.journalFilter, ...newState.journalFilter },
        searchConfig: { ...defaults.searchConfig, ...newState.searchConfig },
        journalMessageEditConfig: { ...defaults.journalMessageEditConfig, ...newState.journalMessageEditConfig },
      };
    });
  }

  public observeMapState(): Observable<ZsMapState> {
    return this._map.asObservable();
  }

  public async toggleDisplayMode() {
    if (!this.isHistoryMode()) {
      //make sure current open change is saved and published first
      await this.finishCurrentChangeset();
      //make sure latest live mapState is backedup on session before entering historyMode
      await this._session.persistMapState();
    } else {
      // Make sure to get the latest mapState when the historyMode is toggled
      // This prevents old states from the history getting applied to the state
      await this.refreshMapState();
    }
    this.updateDisplayState((draft) => {
      if (draft.displayMode === ZsMapDisplayMode.HISTORY) {
        draft.displayMode = ZsMapDisplayMode.DRAW;
        this._snackBar.open(this.i18n.get('toastDrawing'), 'OK', {
          duration: 2000,
        });
      } else {
        draft.displayMode = ZsMapDisplayMode.HISTORY;
        this._snackBar.open(this.i18n.get('toastHistory'), 'OK', {
          duration: 2000,
        });
      }
    });
  }

  public observeIsHistoryMode(): Observable<boolean> {
    return this._display.pipe(
      map((o) => {
        return o.displayMode === ZsMapDisplayMode.HISTORY;
      }),
      distinctUntilChanged((x, y) => x === y),
    );
  }

  public isHistoryMode(): boolean {
    return this._display.value?.displayMode === ZsMapDisplayMode.HISTORY;
  }

  public getHistoryDate() {
    return this._mapHistoryDate.value;
  }

  public observeHistoryDate() {
    return this._mapHistoryDate.asObservable();
  }

  public observeIsCurrentMapData(): Observable<boolean> {
    return this._mapHistoryDate.pipe(
      map((o) => {
        return o === null;
      }),
      distinctUntilChanged((x, y) => x === y),
    );
  }

  public isCurrentMapData(): boolean {
    return this._mapHistoryDate.value === null;
  }

  public observeIsChangesetMergeMode(): Observable<boolean> {
    return this._display.pipe(
      map((o) => {
        return o.displayMode === ZsMapDisplayMode.CHANGESET_MERGE;
      }),
      distinctUntilChanged((x, y) => x === y),
    );
  }

  public isChangesetMergeMode(): boolean {
    return this._display.value?.displayMode === ZsMapDisplayMode.CHANGESET_MERGE;
  }

  public setChangesetMergeMode(active = true) {
    this.updateDisplayState((draft) => {
      if (draft.displayMode !== ZsMapDisplayMode.CHANGESET_MERGE && active) {
        draft.displayMode = ZsMapDisplayMode.CHANGESET_MERGE;
      } else if (!active) {
        draft.displayMode = ZsMapDisplayMode.DRAW;
      }
    });
  }

  public toggleExpertView() {
    this.updateDisplayState((draft) => {
      draft.expertView = !draft.expertView;
      if (draft.expertView) {
        this._snackBar.open(this.i18n.get('toastExpertView'), 'OK', {
          duration: 2000,
        });
      } else {
        this._snackBar.open(this.i18n.get('toastDefaultView'), 'OK', {
          duration: 2000,
        });
      }
    });
  }

  public observeIsExpertView(): Observable<boolean> {
    return this._display.pipe(
      map((o) => {
        return o.expertView;
      }),
      distinctUntilChanged((x, y) => x === y),
    );
  }

  public isExpertView(): boolean {
    return this._display.value?.expertView;
  }

  public observeDisplayState(): Observable<IZsMapDisplayState> {
    return this._display.asObservable();
  }

  public observePrintState(): Observable<IZsMapPrintState> {
    return this._print.asObservable();
  }

  public getPrintCenter(): Coordinate | undefined {
    return this._print.value.printCenter;
  }

  // zoom
  public observeMapZoom(): Observable<number> {
    return this._display.pipe(
      map((o) => {
        if (!o?.mapZoom || o.mapZoom === DEFAULT_ZOOM) {
          return this._session.getDefaultMapZoom();
        }
        return o?.mapZoom;
      }),
      distinctUntilChanged((x, y) => x === y),
    );
  }

  public getMapZoom(): number {
    return this._display.value.mapZoom;
  }

  // dpi
  public observeDPI(): Observable<number> {
    return this._display.pipe(
      map((o) => {
        if (!o?.dpi) {
          return DEFAULT_DPI;
        }
        return o?.dpi;
      }),
      distinctUntilChanged((x, y) => x === y),
    );
  }

  public getDPI(): number {
    return this._display.value.dpi ?? DEFAULT_DPI;
  }

  public observePrintExtent(): Observable<IZsMapPrintExtent> {
    return this._print.pipe(
      map((o) => ({
        dimensions: o.dimensions,
        dpi: o.dpi,
        scale: o.scale,
        autoScaleVal: o.autoScaleVal,
      })),
      distinctUntilChanged((x, y) => isEqual(x, y)),
    );
  }

  public observePositionFlag(): Observable<IPositionFlag> {
    return this._display.pipe(
      map((o) => {
        return o.positionFlag;
      }),
      distinctUntilChanged((x, y) => x === y),
    );
  }

  public observeEnableClustering(): Observable<boolean> {
    return this._display.pipe(
      map((o) => o.enableClustering),
      distinctUntilChanged((x, y) => x === y),
    );
  }

  public observeShowNames(): Observable<boolean> {
    return this._display.pipe(
      map((o) => o.showNames),
      distinctUntilChanged((x, y) => x === y),
    );
  }

  public observeGlobalSymbolScale(): Observable<number> {
    return this._display.pipe(
      map((o) => o.globalSymbolScale ?? 1),
      distinctUntilChanged((x, y) => x === y),
    );
  }

  public setGlobalSymbolScale(scale: number) {
    const nextScale = Number.isFinite(scale) ? Math.max(0.1, scale) : 1;
    this.updateDisplayState((draft) => {
      draft.globalSymbolScale = nextScale;
    });
  }

  public updateShowCurrentLocation(show: boolean) {
    this.updateDisplayState((draft) => {
      draft.showMyLocation = show;
    });
  }

  public updatePositionFlag(positionFlag: IPositionFlag) {
    this.updateDisplayState((draft) => {
      draft.positionFlag = positionFlag;
    });
  }

  public getCurrentPositionFlag(): IPositionFlag {
    return this._display.value.positionFlag;
  }

  public setSelectedFeature(featureId: string | undefined) {
    this._selectedFeature.next(featureId);
  }

  public resetSelectedFeature() {
    this._selectedFeature.next(undefined);
  }

  public setHideSelectedFeature(hide: boolean) {
    this._hideSelectedFeature.next(hide);
  }

  public setMapZoom(zoom: number) {
    this.updateDisplayState((draft) => {
      draft.mapZoom = zoom;
    });
  }

  public updateMapZoom(delta: number) {
    this.updateDisplayState((draft) => {
      draft.mapZoom = draft.mapZoom + delta;
    });
  }

  public setMapZoomScale(scale: number, dpi?: number) {
    this.updateDisplayState((draft) => {
      if (mercatorProjection) {
        if (dpi) {
          draft.dpi = dpi;
        } else {
          dpi = this._display.value.dpi ?? DEFAULT_DPI;
        }
        const desiredResolution = getPointResolution(mercatorProjection, INCHES_PER_METER * dpi, draft.mapCenter, 'm');
        draft.mapZoom = LOG2_ZOOM_0_RESOLUTION - Math.log2(scale / desiredResolution);
      }
    });
  }

  public setDPI(dpi: number) {
    this.updateDisplayState((draft) => {
      draft.dpi = dpi;
    });
  }

  // center
  public observeMapCenter(): Observable<number[]> {
    return this._display.pipe(
      map((o) => {
        if (
          !o?.mapCenter ||
          o.mapCenter.length !== 2 ||
          !o.mapCenter[0] ||
          !o.mapCenter[1] ||
          o.mapCenter[0] === 0 ||
          o.mapCenter[1] === 0 ||
          (o.mapCenter[0] === DEFAULT_COORDINATES[0] && o.mapCenter[1] === DEFAULT_COORDINATES[1])
        ) {
          return this._session.getDefaultMapCenter();
        }
        return o?.mapCenter;
      }),
      distinctUntilChanged((x, y) => areArraysEqual(x, y)),
    );
  }

  public setMapCenter(coordinates: number[]) {
    this.updateDisplayState((draft) => {
      draft.mapCenter = coordinates;
    });
  }

  public getMapCenter() {
    return this._display.value.mapCenter;
  }

  // searchResultFeatures
  public observeSearchResultFeatures(): Observable<Feature<Geometry>[]> {
    return this._searchResultFeatures.pipe(distinctUntilChanged((x, y) => isEqual(x, y)));
  }

  public updateSearchResultFeatures(result: Feature<Geometry>[]) {
    this._searchResultFeatures.next(result);
  }

  public getSearchResultFeatures(): Feature<Geometry>[] {
    return this._searchResultFeatures.value;
  }

  // mapExtent
  public observeMapExtent(): Observable<Extent> {
    return this._display.pipe(
      map((o) => o.mapExtent),
      distinctUntilChanged((x, y) => isEqual(x, y)),
    );
  }

  public setMapExtent(extent: Extent) {
    this.updateDisplayState((draft) => {
      draft.mapExtent = extent;
    });
  }

  public getMapExtent(): Extent {
    return this._display.value.mapExtent;
  }

  // searchConfig
  public observeSearchConfig(): Observable<IZsGlobalSearchConfig> {
    return this._display.pipe(
      map((o) => o.searchConfig),
      distinctUntilChanged((x, y) => isEqual(x, y)),
    );
  }

  public setSearchConfig(searchConfig: IZsGlobalSearchConfig) {
    this.updateDisplayState((draft) => {
      draft.searchConfig = searchConfig;
    });
  }

  public getSearchConfig(): IZsGlobalSearchConfig {
    return this._display.value.searchConfig;
  }

  // changesetConfig
  public observeChangesetConfig(): Observable<IZsChangesetConfig> {
    return this._display.pipe(
      map((o) => o.changesetConfig),
      distinctUntilChanged((x, y) => isEqual(x, y)),
    );
  }

  public updateChangesetConfig(fn: (draft: IZsChangesetConfig) => void) {
    this.updateDisplayState((draft) => {
      fn(draft.changesetConfig);
    });
  }

  public getChangesetConfig(): IZsChangesetConfig {
    return this._display.value.changesetConfig;
  }

  // JournalAddressPreview
  public observeJournalAddressPreview(): Observable<boolean> {
    return this._journalAddressPreview.pipe(distinctUntilChanged((x, y) => isEqual(x, y)));
  }

  public setJournalAddressPreview(active: boolean) {
    this._journalAddressPreview.next(active);
  }

  // JournalMessageEditConfig
  public observeJournalMessageEditConfig(): Observable<IZsJournalMessageEditConfig> {
    return this._display.pipe(
      map((o) => o.journalMessageEditConfig),
      distinctUntilChanged((x, y) => isEqual(x, y)),
    );
  }

  public setJournalMessageEditConfig(journalMessageEditConfig: IZsJournalMessageEditConfig) {
    this.updateDisplayState((draft) => {
      draft.journalMessageEditConfig = journalMessageEditConfig;
    });
  }

  public getJournalMessageEditConfig(): IZsJournalMessageEditConfig {
    return this._display.value.journalMessageEditConfig;
  }

  // source
  public observeMapSource(): Observable<ZsMapStateSource> {
    return this._display.pipe(
      map((o) => {
        return o?.source;
      }),
      distinctUntilChanged((x, y) => x === y),
    );
  }

  public setMapSource(source: ZsMapStateSource) {
    this.updateDisplayState((draft) => {
      draft.source = source;
    });
  }

  // opacity
  public observeMapOpacity(): Observable<number> {
    return this._display.pipe(
      map((o) => {
        return o?.mapOpacity === undefined ? 1 : o.mapOpacity;
      }),
      distinctUntilChanged((x, y) => x === y),
    );
  }

  public setMapOpacity(opacity: number) {
    this.updateDisplayState((draft) => {
      draft.mapOpacity = opacity;
    });
  }

  // draw layers
  public getLayer(layer: string): ZsMapBaseLayer {
    return this._layerCache[layer];
  }

  public getActiveLayer(): ZsMapBaseLayer | undefined {
    return this._display.value.activeLayer ? this._layerCache[this._display.value.activeLayer] : undefined;
  }

  public getShowCurrentLocation(): boolean {
    return this._display.value.showMyLocation;
  }

  public observeActiveLayer(): Observable<ZsMapBaseLayer | undefined> {
    return this._display.pipe(
      map((o) => {
        return o?.activeLayer ? this._layerCache[o?.activeLayer] : undefined;
      }),
      distinctUntilChanged((x, y) => x === y),
    );
  }

  public observeLayers(): Observable<ZsMapBaseLayer[]> {
    return this._map.pipe(
      map((o) => {
        if (o?.layers) {
          const layers: ZsMapBaseLayer[] = [];
          const cache = {};
          for (const layerId of Object.keys(o.layers || {})) {
            if (layerId) {
              if (this._layerCache[layerId]) {
                layers.push(this._layerCache[layerId]);
                cache[layerId] = this._layerCache[layerId];
              } else {
                const layer = new ZsMapDrawLayer(layerId, this);
                layers.push(layer);
                cache[layerId] = layer;
              }
            }
          }
          this._layerCache = cache;
          return layers;
        }
        return [];
      }),
      distinctUntilChanged((x, y) => {
        return areArraysEqual(x.map((o) => o.getId()).sort(), y.map((o) => o.getId()).sort());
      }),
    );
  }

  public mergePolygons(elementA: ZsMapBaseDrawElement, elementB: ZsMapBaseDrawElement) {
    const featureA = elementA.getOlFeature() as Feature<SimpleGeometry>;
    const featureB = elementB.getOlFeature() as Feature<SimpleGeometry>;
    if (featureA.getGeometry()?.getType() === 'Polygon' && featureB.getGeometry()?.getType() === 'Polygon') {
      // A previous merge may still be pending when its result is used in the next merge.
      elementA.flushElementFields(['name', 'coordinates']);
      elementB.flushElementFields(['name', 'coordinates']);
      const newCoordinates: number[][] = [];
      featureA
        ?.getGeometry()
        ?.getCoordinates()
        ?.forEach((c: number[]) => newCoordinates.push(c));
      featureB
        ?.getGeometry()
        ?.getCoordinates()
        ?.forEach((c: number[]) => newCoordinates.push(c));

      elementA.updateElementFields({
        name: (draft) => {
          if (draft.name && elementB.elementState?.name) {
            draft.name = `${draft.name} | ${elementB.elementState?.name}`;
          } else if (draft.name || elementB.elementState?.name) {
            draft.name = draft.name ?? elementB.elementState?.name;
          }
        },
        coordinates: (draft) => {
          draft.coordinates = newCoordinates;
        },
      });
      this.removeDrawElement(elementB.getId());
      this.setSelectedFeature(elementA.getId());
      this.setMergeMode(false);
    }
  }

  public splitPolygon(element: ZsMapBaseDrawElement) {
    const feature = element.getOlFeature() as Feature<SimpleGeometry>;
    if (feature.getGeometry()?.getType() === 'Polygon') {
      const coords = feature.getGeometry()?.getCoordinates() as number[][];
      // we only split polygons which have multiple paths
      if (coords.length <= 1) {
        return;
      }

      for (const group of coords) {
        const state = {
          ...element.elementState,
          coordinates: [group],
        } as ZsMapPolygonDrawElementState;
        // remove id so it's set in addDrawElement
        delete state.id;
        this.addDrawElement(state);
      }

      // remove old element
      this.removeDrawElement(element.getId());
    }
  }

  // layers
  public observeSelectedMapLayers$(): Observable<MapLayer[]> {
    return this._display.pipe(
      map((o) => {
        return o?.layers?.filter((feature) => !feature.deleted);
      }),
      distinctUntilChanged(
        (x, y) => x && y && x.length === y.length && x.map((l, i) => l === y[i]).filter((l) => l).length === x.length,
      ),
    );
  }

  public observeMapLayers$(fullId: string): Observable<MapLayer | undefined> {
    return this._display.pipe(
      map((o) => {
        return o?.layers?.find((layer) => layer.fullId === fullId);
      }),
      distinctUntilChanged((x, y) => x === y),
      takeWhile((layer) => Boolean(layer)),
    );
  }

  public observeSelectedFeature$(): Observable<string | undefined> {
    return this._selectedFeature.asObservable().pipe(distinctUntilChanged((x, y) => x === y));
  }

  public observeHideSelectedFeature$(): Observable<boolean> {
    return this._hideSelectedFeature.asObservable().pipe(debounceTime(100));
  }

  public observeSelectedElement$(): Observable<ZsMapBaseDrawElement | undefined> {
    return combineLatest([this.observeSelectedFeature$(), this.observeDrawElements()]).pipe(
      map(([featureId, elements]) => elements.find((e) => e.getId() === featureId)),
      distinctUntilChanged((x, y) => x === y),
    );
  }

  public addMapLayer(layer: MapLayer) {
    this.updateDisplayState((draft) => {
      let maxIndex = Math.max(...draft.layers.map((f) => f.zIndex));
      maxIndex = Number.isInteger(maxIndex) ? maxIndex + 1 : 0;
      draft.layers.unshift({ ...layer, deleted: false, zIndex: maxIndex });
    });
  }

  public removeMapLayer(index: number) {
    this.updateDisplayState((draft) => {
      draft.layers.splice(index, 1);
    });
  }

  public addDrawLayer(name: string) {
    this.updateMapState((draft) => {
      const id = uuidv4();
      draft.layers![id] = { id, name, type: ZsMapLayerStateType.DRAW };
    });
  }

  public renameDrawLayer(id: string, name: string) {
    this.assertLayerExists(id);
    this.updateMapState((draft) => {
      draft.layers![id].name = name;
    });
  }

  public removeDrawLayer(id: string) {
    this.assertLayerExists(id);

    this.updateMapState((draft) => {
      Object.entries(draft.drawElements ?? [])
        .filter(([, element]) => element.layer === id)
        .forEach(([id]) => {
          delete draft.drawElements![id];
        });

      delete draft.layers![id];
    });
  }

  public activateDrawLayer(id: string) {
    this.assertLayerExists(id);
    this.updateDisplayState((draft) => {
      draft.activeLayer = id;
      Object.keys(draft.layerOpacity).forEach((key) => {
        draft.layerOpacity[key] = 0.5;
      });
      draft.layerOpacity[id] = 1;
    });
  }

  public toggleDrawLayerVisibility(id: string, visible: boolean) {
    this.assertLayerExists(id);
    this.updateDisplayState((draft) => {
      draft.layerVisibility[id] = visible;
    });
  }

  private assertLayerExists(id: string) {
    if (!this._layerCache[id]) {
      throw new Error(`Cannot find layer with id: ${id}`);
    }
  }

  public sortMapLayerUp(index: number) {
    this.updateDisplayState((draft) => {
      const layer = draft.layers[index];
      const currentZIndex = layer.zIndex;

      draft.layers[index - 1].zIndex = currentZIndex;
      layer.zIndex = currentZIndex + 1;
      draft.layers.sort((a, b) => b.zIndex - a.zIndex);
    });
  }

  public reloadAllMapLayers() {
    const layers = [...this._display.value.layers];
    this.updateDisplayState((draft) => {
      draft.layers = [];
    });
    this.updateDisplayState((draft) => {
      for (let i = 0; i < layers.length; i++) {
        const layer = layers[i];
        //update source object
        let source = draft.wmsSources?.find((s) => s.id === layer.source?.id);
        if (!source) {
          source = draft.wmsSources?.find((s) => s.url === layer.source?.url);
        }
        if (source) {
          layers[i] = { ...layer, source };
        }
      }
      draft.layers = layers;
    });
  }

  public replaceMapLayer(item: MapLayer, index: number) {
    this.updateDisplayState((draft) => {
      draft.layers.splice(index, 1);
    });
    this.updateDisplayState((draft) => {
      draft.layers.splice(index, 0, item);
    });
  }

  public observeShowCurrentLocation$(): Observable<boolean> {
    return this._display.pipe(
      map((o) => {
        return o?.showMyLocation;
      }),
      distinctUntilChanged((x, y) => x === y),
    );
  }

  public observeCurrentMapCenter$(): Observable<number[]> {
    if (!this._currentMapCenter) {
      this._currentMapCenter = new BehaviorSubject<number[]>(DEFAULT_COORDINATES);
    }
    return this._currentMapCenter.asObservable();
  }

  public updateCurrentMapCenter$(coordinates: number[]) {
    if (!this._currentMapCenter) {
      this._currentMapCenter = new BehaviorSubject<number[]>(DEFAULT_COORDINATES);
    }
    this._currentMapCenter.next(coordinates);
  }

  public sortMapLayerDown(index: number) {
    this.updateDisplayState((draft) => {
      const layer = draft.layers[index];
      const currentZIndex = layer.zIndex;

      draft.layers[index + 1].zIndex = currentZIndex;
      layer.zIndex = currentZIndex - 1;
      draft.layers.sort((a, b) => b.zIndex - a.zIndex);
    });
  }

  public setMapLayerOpacity(index: number, opacity: number | null) {
    this.updateDisplayState((draft) => {
      draft.layers[index].opacity = opacity ?? 0;
    });
  }

  public toggleMapLayer(item: MapLayer, index: number) {
    const hidden = !item.hidden;
    this.updateDisplayState((draft) => {
      draft.layers[index].hidden = hidden;
    });
  }

  public getActiveLayerState(): ZsMapLayerState | undefined {
    return this._map.value.layers?.[this._display.value.activeLayer || ''];
  }

  public setGlobalWmsSources(sources: WmsSource[]) {
    this._globalWmsSources.next(sources);
  }

  public getGlobalWmsSources() {
    return this._globalWmsSources.value;
  }

  public setGlobalMapLayers(mapLayers: MapLayer[]) {
    this._globalMapLayers.next(mapLayers);
  }

  public getGlobalMapLayers() {
    return this._globalMapLayers.value;
  }

  public observeGlobalMapLayers$() {
    return this._globalMapLayers.asObservable();
  }

  public addWmsSource(source: WmsSource) {
    this.updateDisplayState((draft) => {
      if (!draft.wmsSources) {
        draft.wmsSources = [];
      }
      draft.wmsSources.push(source);
    });
  }

  public removeWmsSource(source: WmsSource) {
    const index = this._display.value.wmsSources?.findIndex((o) => o === source) ?? -1;
    if (index === -1) {
      throw new Error('source to remove not found');
    }
    this.updateDisplayState((draft) => {
      if (draft.wmsSources) {
        draft.wmsSources.splice(index, 1);
      }
    });
  }

  public setWmsSources(sources: WmsSource[]) {
    this.updateDisplayState((draft) => {
      draft.wmsSources = sources;
    });
  }

  public observeWmsSources$() {
    return this._display.pipe(
      map((o) => {
        return o?.wmsSources;
      }),
      distinctUntilChanged((x, y) => x === y && x?.length === y?.length),
    );
  }

  public addDrawElement(element: ZsMapDrawElementState): ZsMapDrawElementState | null {
    const activeLayerState = this.getActiveLayerState();
    if (activeLayerState?.type === ZsMapLayerStateType.DRAW) {
      const sign = Signs.getSignById(element.symbolId) ?? ({} as Sign);
      if (!sign.createdBy) sign.createdBy = this._session.getLabel();
      defineDefaultValuesForSignature(sign);
      const drawElement: ZsMapDrawElementState = {
        ...element,
        color: sign.color,
        protected: sign.protected,
        iconSize: sign.iconSize,
        hideIcon: sign.hideIcon,
        createdBy: sign.createdBy,
        iconsOffset: sign.iconsOffset,
        rotation: sign.rotation,
        iconOpacity: sign.iconOpacity,
        style: sign.style,
        arrow: sign.arrow,
        strokeWidth: sign.strokeWidth,
        fillStyle: { ...sign.fillStyle, name: sign.fillStyle?.name ?? '' },
        fillOpacity: sign.fillOpacity,
        fontSize: sign.fontSize,
        id: uuidv4(),
        nameShow: true,
        createdAt: Date.now(),
      };

      const currentMessage = this._journal.drawingEntry;
      if (currentMessage) {
        //on insert or past an element while drawing message all old/copied numbers should be overridden
        drawElement.reportNumber = [currentMessage.messageNumber];
      }

      this.updateMapState((draft) => {
        if (!draft.drawElements) {
          draft.drawElements = {};
        }
        if (!drawElement.id) {
          drawElement.id = uuidv4();
        }
        draft.drawElements[drawElement.id] = drawElement;
      });

      this.addRecentlyUsedElement(element);

      return drawElement;
    }

    return null;
  }

  private addRecentlyUsedElement(element: ZsMapDrawElementState) {
    if (!element) {
      return;
    }

    let elements = this._recentlyUsedElement.getValue();
    elements = elements.filter((e) => e.symbolId !== element.symbolId);
    elements.unshift(element);

    elements.splice(10, elements.length - 10);
    this._recentlyUsedElement.next(elements);
  }

  public observableRecentlyUsedElement() {
    return this._recentlyUsedElement.asObservable();
  }

  public updateDrawElementState<T extends keyof ZsMapDrawElementState>(
    id: string,
    field: T,
    value: ZsMapDrawElementState[T],
  ) {
    this.updateMapState((draft) => {
      if (draft?.drawElements?.[id]) {
        draft.drawElements[id][field] = value;
      }
    });
  }

  public removeDrawElement(id: string) {
    this.updateMapState((draft) => {
      if (draft.drawElements?.[id]) {
        delete draft.drawElements[id];
      }
    });
    if (this._selectedFeature.value === id) {
      this.setSelectedFeature(undefined);
    }
  }

  public getDrawElementState(id: string): ZsMapDrawElementState | undefined {
    return this._map.value.drawElements?.[id];
  }

  public getDrawElement(id: string) {
    return this._drawElementCache[id];
  }

  public observeDrawElements(): Observable<ZsMapBaseDrawElement[]> {
    return this._map.pipe(
      map((o) => {
        if (o?.drawElements) {
          const elements: ZsMapBaseDrawElement[] = [];
          const cache = {};
          for (const elementId of Object.keys(o.drawElements || {})) {
            if (elementId) {
              if (this._drawElementCache[elementId]) {
                elements.push(this._drawElementCache[elementId]);
                cache[elementId] = this._drawElementCache[elementId];
              } else {
                const element = DrawElementHelper.createInstance(elementId, this);
                elements.push(element);
                cache[elementId] = element;
              }
            }
          }

          // unsubscribe old elements
          for (const id of Object.keys(this._drawElementCache)) {
            if (!cache[id]) {
              this._drawElementCache[id].unsubscribe();
            }
          }

          this._drawElementCache = cache;
          return elements;
        }
        return [];
      }),
      distinctUntilChanged((x, y) => {
        return areArraysEqual(x.map((o) => o.getId()).sort(), y.map((o) => o.getId()).sort());
      }),
    );
  }

  public undoMapStateChange() {
    if (this._mapInversePatches.value.length - this._undoStackPointer.value === 0) {
      return;
    }

    const newUndoStackPointer = this._undoStackPointer.value + 1;
    const patchIndex = this._mapInversePatches.value.length - newUndoStackPointer;

    const lastPatch = this._mapInversePatches.value.slice(patchIndex, patchIndex + 1);
    const lastPatchInverse = this._mapPatches.value.slice(patchIndex, patchIndex + 1);

    const oldState = this._map.value;
    const newState = applyPatches<ZsMapState>(oldState, lastPatch);
    //addChange called without await
    this._changeset.addChange(oldState, lastPatch, lastPatchInverse);
    this._map.next(newState);

    this._undoStackPointer.next(newUndoStackPointer);
  }

  public redoMapStateChange() {
    if (this._undoStackPointer.value === 0) {
      return;
    }

    const newUndoStackPointer = this._undoStackPointer.value - 1;
    const patchIndex = this._mapInversePatches.value.length - newUndoStackPointer;

    const lastPatch = this._mapPatches.value.slice(patchIndex - 1, patchIndex);
    const lastPatchInverse = this._mapInversePatches.value.slice(patchIndex - 1, patchIndex);

    const oldState = this._map.value;
    const newState = applyPatches<ZsMapState>(oldState, lastPatch);
    //addChange called without await
    this._changeset.addChange(oldState, lastPatch, lastPatchInverse);
    this._map.next(newState);

    this._undoStackPointer.next(newUndoStackPointer);
  }

  public observeHistory() {
    return this._undoStackPointer.pipe(
      map((x) => ({
        canUndo: this._mapInversePatches.value.length - x > 0,
        canRedo: x > 0,
      })),
    );
  }

  public updateMapState(fn: (draft: ZsMapState) => void, preventPatches = false) {
    const mapState = this._map.value || {};
    if (!preventPatches && !this._session.hasWritePermission() && this._session.isArchived()) {
      return mapState;
    }
    const newState = produce<ZsMapState>(mapState, fn, (patches, inversePatches) => {
      if (preventPatches || this.isChangesetMergeMode()) {
        return;
      }
      this._mapPatches.value.push(...patches);
      this._mapPatches.next(this._mapPatches.value);
      this._mapInversePatches.value.push(...inversePatches.reverse());
      this._mapInversePatches.next(this._mapInversePatches.value);
      this._undoStackPointer.next(0);

      // Only publish map state changes when not in history mode
      if (!this.isHistoryMode() || this.isCurrentMapData()) {
        //do not await for addChange, not needed as updateMapState is often callen in debounce/asyncron context
        this._changeset.addChange(mapState, patches, inversePatches);
      }
    });
    this._map.next(newState);
    return newState;
  }

  public applyMapStatePatches(patches: Patch[]) {
    if (!this.isHistoryMode() || this.isCurrentMapData()) {
      const newState = applyPatches(this._map.value, patches);
      this._map.next(newState);
    }
  }

  public applyChangesets(changesets: IZsChangeset[]) {
    let mapState = this._map.value;
    let anyApplied = false;
    try {
      for (const changeset of changesets) {
        mapState = this._changeset.applyChangeset(mapState, changeset);
        anyApplied = true;
      }
    } finally {
      if (anyApplied) {
        this._map.next(mapState);
      }
    }
  }

  public unapplyChangesets(changesets: IZsChangeset[]) {
    let mapState = this._map.value;
    let anyUnapplied = false;
    try {
      for (const changeset of changesets.reverse()) {
        mapState = this._changeset.unapplyChangeset(mapState, changeset);
        anyUnapplied = true;
      }
    } finally {
      if (anyUnapplied) {
        this._map.next(mapState);
      }
    }
  }

  public stashCurrentChangeset(stash = true, chatchErrors = false) {
    const mapState = this._changeset.stashChangeset(this._map.value, null, stash, chatchErrors);
    this._map.next(mapState);
    //TODO deactivate undo/redo
    return mapState;
  }

  public addIncommingChangeset(changeset: IZsChangeset, sign: string) {
    changeset.applied = false;
    if (
      !this.isChangesetMergeMode() &&
      //in hidden mode it apply incoming changes directly (also if same element would be changed)
      (!this._changeset.hasChanges() || this._changeset.changesetConfig().hiddenMode) &&
      (!this.isHistoryMode() || this.isCurrentMapData())
    ) {
      this.applyChangesets([changeset]);
    } else {
      this._changeset.addIncomming(changeset);
    }
    const operation = this._session.getOperation();
    if (operation) {
      if (!operation.changesetSigns) {
        operation.changesetSigns = {};
      }
      operation.changesetSigns[changeset.id] = sign;
    }
  }

  public async finishCurrentChangeset(applyUnhandledPatchesAfterwards = true) {
    await this._changeset.finishChangeset(this._map.value, applyUnhandledPatchesAfterwards);
  }

  public async handleUnhandledPatches() {
    if (!this.isHistoryMode() || this.isCurrentMapData()) {
      await this._changeset.handleUnhandledPatches();
    }
  }

  public getErrorChangesetConflicts() {
    return this._changeset.getErrorChangesetConflicts(this._map.value);
  }

  public updateDisplayState(fn: (draft: IZsMapDisplayState) => void): void {
    const newState = produce<IZsMapDisplayState>(this._display.value || {}, fn, (patches, inversePatches) => {
      this._displayPatches.value.push(...patches);
      this._displayPatches.next(this._displayPatches.value);
      this._displayInversePatches.value.push(...inversePatches);
      this._displayInversePatches.next(this._displayInversePatches.value);
    });
    this._display.next(newState);
  }

  public updatePrintState(fn: (draft: IZsMapPrintState) => void): void {
    const newState = produce<IZsMapPrintState>(this._print.value || {}, fn);
    this._print.next(newState);
  }

  public filterAll(active: boolean, featureTypes: string[]) {
    this.updateDisplayState((draft) => {
      draft.hiddenSymbols = active ? [...Signs.SIGNS.map((s) => s.id!)] : [];
      draft.hiddenFeatureTypes = active ? featureTypes : [];
    });
  }

  public toggleSymbol(symbolId?: number) {
    if (!symbolId) {
      return;
    }
    this.updateDisplayState((draft) => {
      toggleInArray<number>(draft.hiddenSymbols, symbolId);
    });
  }

  public toggleFeatureType(featureType: string) {
    if (!featureType) {
      return;
    }
    this.updateDisplayState((draft) => {
      toggleInArray<string>(draft.hiddenFeatureTypes, featureType);
    });
  }

  public toggleClustering() {
    this.updateDisplayState((draft) => {
      draft.enableClustering = !draft.enableClustering;
    });
  }

  public toggleShowNames() {
    this.updateDisplayState((draft) => {
      draft.showNames = !draft.showNames;
    });
  }

  public observeHiddenSymbols() {
    return this._display.pipe(
      map((o) => {
        return o?.hiddenSymbols;
      }),
      distinctUntilChanged((x, y) => x === y),
    );
  }
  public observeHiddenFeatureTypes() {
    return this._display.pipe(
      map((o) => {
        return o?.hiddenFeatureTypes.filter((f) => f !== undefined);
      }),
      distinctUntilChanged((x, y) => x === y),
    );
  }

  public updateFeatureHighlighted(featureId: string, value: boolean) {
    if (!featureId) {
      return;
    }
    this.updateDisplayState((draft) => {
      addOrRemoveInArray<string>(draft.highlightedFeature, featureId, value);
    });
  }

  public replaceHighlightedFeatures(featureIds: string[]) {
    this.updateDisplayState((draft) => {
      draft.highlightedFeature = featureIds;
    });
  }

  public observeHighlightedFeature() {
    return this._display.pipe(
      map((o) => {
        return o?.highlightedFeature.filter((f) => f !== undefined);
      }),
      distinctUntilChanged((x, y) => isEqual(x, y)),
    );
  }

  public setMergeMode(mergeMode: boolean) {
    this._mergeMode.next(mergeMode);
  }

  public observeMergeMode(): Observable<boolean> {
    return this._mergeMode.asObservable();
  }

  public isMergeMode(): boolean {
    return this._mergeMode.value;
  }

  public setDrawHoleMode(drawHoleMode: boolean) {
    this._drawHoleMode.next(drawHoleMode);
  }

  public toggleDrawHoleMode() {
    this.setDrawHoleMode(!this._drawHoleMode.getValue());
  }

  public observeDrawHoleMode(): Observable<boolean> {
    return this._drawHoleMode.asObservable();
  }

  public async refreshMapState(submitOutgoing = true): Promise<void> {
    const operationId = this._session.getOperationId();
    if (operationId) {
      const sha256 = async (str: string): Promise<string> => {
        const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
        return Array.prototype.map
          .call(new Uint8Array(buf), (x) => `00${(x as number).toString(16)}`.slice(-2))
          .join('');
      };
      let operation = await this._operationService.getOperation(operationId);
      if (!operation?.mapState) {
        //on load error / offline, get back saved mapState to prevent "work" on history snapshot
        operation = this._session.getOperation();
      }
      if (operation?.changesets) {
        const sessionOperation = this._session.getOperation();
        if (sessionOperation) {
          sessionOperation.changesets = operation.changesets;
        }
      }
      if (operation?.mapState) {
        const [oldDigest, newDigest] = await Promise.all([
          sha256(JSON.stringify(this._map.value)),
          sha256(JSON.stringify(operation.mapState)),
        ]);
        if (oldDigest !== newDigest) {
          this.setMapState(operation.mapState, null);

          if (!this.isHistoryMode() && submitOutgoing) {
            try {
              //all incoming should already be applied as server send actual changeset, but to be sure check anyway
              this._changeset.applyIncommingChangesets();

              await this._changeset.submitOutgoing();
            } catch (error) {
              console.error(error);
            }
          }
        } else {
          this._mapHistoryDate.next(null);
        }
      }
    }
  }

  public getCoordinates() {
    return this._cursor.asObservable();
  }

  public setCoordinates(coordinate: Coordinate) {
    this._cursor.next(coordinate);
  }

  observeIsReadOnly(): Observable<boolean> {
    return merge(
      this.observeIsHistoryMode(),
      this.observeIsChangesetMergeMode(),
      this._session.observeHasWritePermission(),
      this._session.observeIsArchived(),
    ).pipe(
      map(() => {
        return this.isReadOnly();
      }),
    );
  }

  isReadOnly(): boolean {
    const isHistoryMode = this.isHistoryMode();
    const isChangesetMergeMode = this.isChangesetMergeMode();
    const hasWritePermission = this._session.hasWritePermission();
    const isArchived = this._session.isArchived();
    return !hasWritePermission || isArchived || isHistoryMode || isChangesetMergeMode;
  }

  public canAddElements(): boolean {
    const elementCount = Object.keys(this._drawElementCache).length;

    return !this._session.isGuest() || elementCount < MAX_DRAW_ELEMENTS_GUEST;
  }

  public observeDrawElementCount(): Observable<number> {
    return this.observeDrawElements().pipe(map((res) => res.length));
  }

  public observeJournalSort(): Observable<Sort> {
    return this._display.pipe(
      map((o) => {
        return o.journalSort;
      }),
      filter((x) => Boolean(x)),
      distinctUntilChanged((x, y) => x === y),
    );
  }

  public setJournalSort(journalSort: Sort) {
    if (!isEqual(this._display.value.journalSort, journalSort)) {
      this.updateDisplayState((draft) => {
        draft.journalSort = journalSort;
      });
    }
  }

  public observeJournalFilter(): Observable<IZsJournalFilter> {
    return this._display.pipe(
      map((o) => {
        return o.journalFilter;
      }),
      distinctUntilChanged((x, y) => isEqual(x, y)),
    );
  }

  public setJournalFilter(journalFilter: IZsJournalFilter) {
    if (!isEqual(this._display.value.journalFilter, journalFilter)) {
      this.updateDisplayState((draft) => {
        draft.journalFilter = journalFilter;
      });
    }
  }

  public setActiveView(view: VIEW_NAMES) {
    this._activeView.next(view);
  }

  public getActiveView(): VIEW_NAMES {
    return this._activeView.value;
  }

  public observeActiveView(): Observable<VIEW_NAMES> {
    return this._activeView.pipe(distinctUntilChanged((x, y) => isEqual(x, y)));
  }

  public removeUrlFragment(ifStartsWith?: string) {
    if (ifStartsWith) {
      if (!this.urlFragment()?.startsWith(ifStartsWith)) {
        return;
      }
    }
    const newUrl = this._router
      .createUrlTree([], {
        relativeTo: this._router.routerState.root,
        queryParamsHandling: 'preserve',
        preserveFragment: false,
      })
      .toString();

    //to create new history entry
    this._location.go(newUrl);
    //to call NavigationEnd handler
    this._router.navigateByUrl(newUrl, { skipLocationChange: true });
  }
}
