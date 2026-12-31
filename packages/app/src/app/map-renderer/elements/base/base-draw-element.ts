import { IZsMapBaseDrawElementState, ZsMapDrawElementState, ZsMapElementToDraw } from '@zskarte/types';
import { Feature } from 'ol';
import { Geometry } from 'ol/geom';
import { Type } from 'ol/geom/Geometry';
import { Draw } from 'ol/interaction';
import { Options } from 'ol/interaction/Draw';
import VectorSource from 'ol/source/Vector';
import { Observable } from 'rxjs';
import { distinctUntilChanged, map, takeUntil } from 'rxjs/operators';
import { areCoordinatesEqual } from '../../../helper/coordinates';
import { ZsMapStateService } from '../../../state/state.service';
import { Signs } from '../../signs';
import { ZsMapBaseElement } from './base-element';
import { ZsMapOLFeatureProps } from './ol-feature-props';

type FieldUpdate = (draft: ZsMapDrawElementState) => void;

export abstract class ZsMapBaseDrawElement<
  T extends ZsMapDrawElementState = ZsMapDrawElementState,
> extends ZsMapBaseElement<T> {
  public elementState?: T;
  private readonly _pendingUpdates = new Map<string, { timer: number; fields: Set<string>; update: FieldUpdate }>();

  constructor(
    protected override _id: string,
    protected override _state: ZsMapStateService,
  ) {
    super(_id, _state);
    this._olFeature.set(ZsMapOLFeatureProps.IS_DRAW_ELEMENT, true);
    this._olFeature.set(ZsMapOLFeatureProps.DRAW_ELEMENT_ID, _id);
    this._element = this._state.observeMapState().pipe(
      map((o) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        return o.drawElements?.[this._id] as any;
      }),
      distinctUntilChanged((x, y) => x === y),
      takeUntil(this._unsubscribe),
    );
    this._element.pipe(takeUntil(this._unsubscribe)).subscribe((element) => {
      if (!element) {
        this.unsubscribe();
        return;
      }
      this._setSignatureState(element);
    });
  }

  private _setSignatureState(state: T | undefined) {
    this.elementState = state;
    if (!state) return;
    const symbol = Signs.getSignById(state.symbolId) ?? {};
    const sig = this._olFeature.get('sig');
    this._olFeature.set('sig', {
      ...sig,
      ...symbol,
      label: state.name,
      labelShow: state.nameShow,
      color: state.color,
      createdBy: state.createdBy,
      protected: state.protected,
      iconSize: state.iconSize,
      hideIcon: state.hideIcon,
      iconsOffset: state.iconsOffset,
      rotation: state.rotation,
      iconOpacity: state.iconOpacity,
      style: state.style,
      arrow: state.arrow,
      strokeWidth: state.strokeWidth,
      fillStyle: { ...state.fillStyle },
      fillOpacity: state.fillOpacity,
      fontSize: state.fontSize,
      text: state['text'],
      zindex: state.zindex,
      reportNumber: state.reportNumber,
      affectedPersons: state.affectedPersons,
      hazardCode: state.hazardCode,
      unNumber: state.unNumber,
      hierarchyLevel: state.hierarchyLevel,
      organization: state.organization,
      formationDetail: state.formationDetail,
      additionalInfo: state.additionalInfo,
      formationNumber: state.formationNumber,
      formationLocation: state.formationLocation,
    });
  }

  private _doInitialize(element: IZsMapBaseDrawElementState): void {
    if (!this._isInitialized) {
      this._initialize(element);
      this._setSignatureState(element as T);
    }

    this._isInitialized = true;
  }

  public observeCoordinates(): Observable<number[] | number[][] | undefined> {
    return this._element.pipe(
      map((o) => {
        if (o?.coordinates) {
          this._doInitialize(o);
        }
        return o?.coordinates;
      }),
      distinctUntilChanged((x, y) => areCoordinatesEqual(x, y)),
      takeUntil(this._unsubscribe),
    );
  }

  public override unsubscribe(): void {
    for (const { timer } of this._pendingUpdates.values()) {
      window.clearTimeout(timer);
    }
    this._pendingUpdates.clear();
    super.unsubscribe();
  }

  public updateElementState(update: FieldUpdate, field: string) {
    this.updateElementFields({ [field]: update });
  }

  public updateElementFields(updates: Record<string, FieldUpdate>) {
    const fields = new Set(Object.keys(updates));
    if (this._unsubscribe.isStopped || !fields.size) return;

    // Keep a multi-field edit in one state change, skipping only fields superseded by later edits.
    const timer = window.setTimeout(() => this.flushElementFields([...fields]), 250);
    for (const field of fields) {
      const previous = this._pendingUpdates.get(field);
      if (previous) {
        previous.fields.delete(field);
        if (!previous.fields.size) window.clearTimeout(previous.timer);
      }
      this._pendingUpdates.set(field, { timer, fields, update: updates[field] });
    }
  }

  public flushElementFields(fields: string[]): void {
    const updates: FieldUpdate[] = [];
    for (const field of fields) {
      const pending = this._pendingUpdates.get(field);
      if (!pending) continue;
      updates.push(pending.update);
      this._pendingUpdates.delete(field);
      pending.fields.delete(field);
      if (!pending.fields.size) window.clearTimeout(pending.timer);
    }
    if (!updates.length) return;
    this._state.updateMapState((draft) => {
      const element = draft.drawElements?.[this._id];
      if (element) updates.forEach((update) => update(element));
    });
  }

  public setCoordinates(coordinates: number[] | number[][] | undefined): void {
    this.updateElementState((draft) => {
      draft.coordinates = coordinates;
    }, 'coordinates');
  }

  public observeLayer(): Observable<string | undefined> {
    return this._element.pipe(
      map((o) => {
        return o?.layer;
      }),
      distinctUntilChanged((x, y) => x === y),
      takeUntil(this._unsubscribe),
    );
  }

  // static handlers for drawing
  public static getOlDrawHandler(state: ZsMapStateService, element: ZsMapElementToDraw): Draw {
    const draw = new Draw(
      this._enhanceOlDrawOptions({
        source: new VectorSource({ wrapX: false }),
        type: this._getOlDrawType(element.symbolId),
      }),
    );
    draw.on('drawend', (event) => {
      this._parseFeature(event.feature, state, element);
    });
    return draw;
  }
  protected static _getOlDrawType(symbolId?: number): Type {
    throw new Error(`static fn _getOlDrawType is not implemented ${symbolId}`);
  }
  protected static _enhanceOlDrawOptions(options: Options) {
    return options;
  }
  protected static _parseFeature(
    event: Feature<Geometry>,
    state: ZsMapStateService,
    element: ZsMapElementToDraw,
  ): void {
    console.error('static fn _parseFeature is not implemented', { event, state, element });
    throw new Error('static fn _parseFeature is not implemented');
  }
}
