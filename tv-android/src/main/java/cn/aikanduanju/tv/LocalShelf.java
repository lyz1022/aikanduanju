package cn.aikanduanju.tv;

import android.graphics.Canvas;
import android.graphics.Paint;
import android.text.TextUtils;
import android.view.*;
import android.widget.*;
import java.util.*;
import static android.view.KeyEvent.*;
import static cn.aikanduanju.tv.Ui.*;
import static cn.aikanduanju.tv.Library.*;

final class LocalShelf {
    private static final int PAGE=14, COLS=7;
    private final LibraryView host;
    private final Ui ui;
    private final LocalCatalog data=new LocalCatalog();
    private final List<Show> rows=data.results;
    private final List<View> tools=new ArrayList<>(), cards=new ArrayList<>();
    private final List<WatchBar> bars=new ArrayList<>();
    private final ShelfSelection.Press press=new ShelfSelection.Press();
    private final ShelfSelection.Order order=new ShelfSelection.Order();
    private boolean reveal;
    private int originTool=-1;
    private int pos, slot, from=-1, eye=-1, filterIndex, first;
    private String selected="";
    private TextView footer, heading, line, description, watch;
    private ImageView backdrop;
    private FrameLayout overlay, page;
    LocalShelf(LibraryView host){this.host=host;ui=host.ui;}
    View eyeButton(){return eye>=0?tools.get(eye):null;}
    void rememberTool(View focused){from=tools.indexOf(focused);}
    void restore(LocalShelf previous){
        data.kind=previous.data.kind;data.tag=previous.data.tag;
        data.order=previous.data.order;data.applied=previous.data.applied.clone();
        selected=previous.selected;slot=previous.slot;
    }
    boolean revealed(){return reveal&&host.account.localAdult;}
    void hide(){
        reveal=false;originTool=-1;order.clear();press.cancel();
        if(from==eye)from=-1;
        data.update(host.all,false);
        locate();
    }
    private String source(String id){
        String label=host.account.sources.get(id);
        return label==null?id:label;
    }
    private void locate(){
        for(int i=0;i<rows.size();i++)if(rows.get(i).key.equals(selected)){
            if(pos!=i)slot=i%PAGE;
            pos=i;return;
        }
        pos=selected.isEmpty()?0:Math.max(0,Math.min(pos,rows.size()-1));
        slot=pos%PAGE;selected="";
    }
    private void change(){
        order.clear();
        String tag=data.tag;
        selected="";pos=slot=0;originTool=-1;
        host.home();
        if(!tag.isEmpty()&&data.tag.isEmpty())Toast.makeText(host.a,"已切换到全部题材",Toast.LENGTH_SHORT).show();
    }
    void revealAfterConfirmation(){
        if(!host.account.localAdult)return;
        reveal=true;from=0;
        data.update(host.all,true);
        for(Show s:rows)if(LocalCatalog.mature(s)){selected=s.key;break;}
        locate();slot=pos%PAGE;
    }
    private void toggle(){
        if(!host.account.localAdult){if(host.account.mayConfirm)host.confirmVisibility();return;}
        order.clear();
        reveal=!reveal;
        data.update(host.all,revealed());
        if(reveal)for(Show s:rows)if(LocalCatalog.mature(s)){selected=s.key;break;}
        locate();slot=pos%PAGE;host.home();
    }
    void enter(){
        if(from>=0&&from<tools.size())focus(tools.get(from));
        else if(!cards.isEmpty())focus(cards.get(pos%PAGE));
        else focus(tools.get(first));
    }
    private TextView button(FrameLayout root,String text,int x,int y,int w,int h,boolean selected,Runnable action){
        TextView t=ui.button(root,text,x,y,w,h,selected,action);
        View.OnFocusChangeListener paint=(v,f)->{
            ui.pill(t,f,selected,MUTED,h/2);
        };
        t.setOnFocusChangeListener(paint);paint.onFocusChange(t,false);
        return t;
    }
    private void tool(FrameLayout parent,String label,int x,int width,boolean checked,Runnable run){
        int index=tools.size();
        TextView t=button(parent,label,x,82,width,33,checked,()->{from=index;run.run();});
        tools.add(t);
        RemoteSounds.menuItem(t);
        View.OnFocusChangeListener paint=t.getOnFocusChangeListener();
        t.setOnFocusChangeListener((v,f)->{
            paint.onFocusChange(v,f);
            if(f)host.hydrate(null,null);
            if(footer!=null&&!rows.isEmpty()){
                footer.setVisibility(f?View.VISIBLE:View.INVISIBLE);
                if(backdrop==null){
                    heading.setVisibility(f?View.INVISIBLE:View.VISIBLE);
                    watch.setVisibility(f?View.INVISIBLE:View.VISIBLE);
                }
                if(f)footer.setText(host.a.getString(R.string.tv_local_filter_hint,summary(data.applied,true),data.order));
            }
        });
        t.setOnKeyListener((v,k,e)->{
            if(e.getAction()!=ACTION_DOWN)return false;
            if(k==KEYCODE_DPAD_UP){from=index;host.top();}
            else if(k==KEYCODE_DPAD_DOWN){originTool=index;from=-1;enter();}
            else if(k==KEYCODE_DPAD_LEFT||k==KEYCODE_DPAD_RIGHT)
                focus(tools.get(Math.max(0,Math.min(index+(k==KEYCODE_DPAD_LEFT?-1:1),tools.size()-1))));
            else return false;
            return true;
        });
    }
    private void toolbar(FrameLayout root){
        int x=51;eye=-1;
        if(host.account.mayConfirm){
            eye=0;tool(root,"",x,34,revealed(),this::toggle);
            View key=tools.get(0);
            key.setContentDescription(revealed()?"隐藏 18+ 内容":"显示 18+ 内容");
            View icon=new View(host.a){
                final Paint pen=new Paint(Paint.ANTI_ALIAS_FLAG);
                @Override protected void onDraw(Canvas c){
                    pen.setStrokeWidth(ui.u(2));pen.setStyle(Paint.Style.STROKE);
                    pen.setColor(key.hasFocus()?BG:revealed()?ACCENT:INK);
                    c.drawOval(ui.u(2),ui.u(5),ui.u(22),ui.u(19),pen);
                    c.drawCircle(ui.u(12),ui.u(12),ui.u(3),pen);
                    if(!revealed())c.drawLine(ui.u(3),ui.u(2),ui.u(21),ui.u(22),pen);
                }
            };
            ui.put(root,icon,x+5,86,24,24);
            View.OnFocusChangeListener old=key.getOnFocusChangeListener();
            key.setOnFocusChangeListener((v,f)->{old.onFocusChange(v,f);icon.invalidate();
                if(footer!=null && !rows.isEmpty()){
                    if(f)footer.setText(revealed()?"按确定隐藏 18+ 内容":"按确定显示 18+ 内容");
                    else footer.setText(host.a.getString(R.string.tv_local_order,summary(data.applied,true),data.order));
                }});
            x+=38;
        }
        first=tools.size();
        boolean sourcesOnly=data.kinds.isEmpty()&&data.tags.isEmpty();
        tool(root,"全部",x,54,sourcesOnly?data.applied[0].isEmpty():data.kind.isEmpty(),()->{
            if(sourcesOnly)data.applied[0]="";else data.kind="";
            change();
        });x+=55;
        for(String kind:data.kinds){tool(root,kind,x,54,kind.equals(data.kind),()->{data.kind=kind;change();});x+=55;}
        if(!data.tags.isEmpty()){
            ui.put(root,new View(host.a),x+8,90,1,17).setBackgroundColor(0x46ffffff);
            x+=18;
            // Both menus use the same order and only tags available in this category.
            int firstTag=tools.size();
            List<String> ordered=host.recent.orderedTags(data.tags);
            int n=Math.min(5,ordered.size());
            List<String> quick=new ArrayList<>(ordered.subList(0,n));
            if(!data.tag.isEmpty()&&!quick.contains(data.tag))quick.set(n-1,data.tag);
            int weights=0;
            for(String t:quick)weights+=Math.min(6,t.length()+2);
            for(String value:quick){
                int weight=Math.min(6,value.length()+2);
                int width=Math.min(115,(628-x)*weight/weights);
                tool(root,value,x,width-1,value.equals(data.tag),()->chooseTag(value.equals(data.tag)?"":value,firstTag));
                x+=width;weights-=weight;
            }
            tool(root,"全部题材",628,85,false,()->{
                List<String> list=new ArrayList<>(ordered);list.add(0,"");
                picker("全部题材",list,data.tag,Math.max(0,list.indexOf(data.tag)),v->chooseTag(v,firstTag));
            });
        }else if(data.sources.size()>1){
            // 旧电视接口没有题材时，只提供有明确授权且存在可见作品的来源。
            ui.put(root,new View(host.a),x+7,90,1,17).setBackgroundColor(0x46ffffff);
            x+=16;
            int n=Math.min(4,data.sources.size()),width=Math.min(116,(628-x)/n);
            for(int i=0;i<n;i++){
                String id=data.sources.get(i);
                tool(root,source(id),x,width-2,id.equals(data.applied[0]),()->{
                    data.applied[0]=id.equals(data.applied[0])?"":id;change();
                });
                x+=width;
            }
            if(data.sources.size()>n)tool(root,"全部来源",628,85,false,()->{
                List<String> list=new ArrayList<>(data.sources);list.add(0,"");
                picker("来源",list,data.applied[0],Math.max(0,list.indexOf(data.applied[0])),v->{data.applied[0]=v;change();});
            });
        }
        filterIndex=tools.size();
        int count=0;for(String field:data.applied)if(!field.isEmpty())count++;
        tool(root,count==0?"筛选":"筛选 "+count,720,78,count!=0,()->filters(data.applied.clone()));
        tool(root,"↕ "+data.order,801,109,false,this::sort);
    }
    private void chooseTag(String tag,int firstTag){
        data.tag=tag;
        if(!tag.isEmpty()){
            host.recent.tag(tag);
            int index=host.recent.orderedTags(data.tags).indexOf(tag);
            if(index>=0)from=firstTag+Math.min(index,4);
        }
        change();
    }
    void draw(FrameLayout root,boolean enter){
        page=root;overlay=null;cards.clear();tools.clear();heading=null;backdrop=null;footer=null;
        bars.clear();press.cancel();
        data.update(host.all,revealed());order.restore(rows);locate();toolbar(root);
        if(rows.isEmpty()){
            boolean filtered=!data.kind.isEmpty()||!data.tag.isEmpty();
            for(String field:data.applied)if(!field.isEmpty())filtered=true;
            host.hydrate(null,null);
            ui.emptyArt(ui.backdrop(root),R.drawable.empty_screen);
            ui.label(root,filtered?"没有符合条件的本地作品":"本地片库暂无作品",52,204,490,56,34,INK,true);
            ui.label(root,filtered?summary(data.applied,true):"添加作品后，可在这里刷新片库",53,264,458,56,17,MUTED,false).setMaxLines(2);
            boolean second=filtered||!host.account.sources.isEmpty();
            TextView reset=button(root,filtered?"清空全部条件":"刷新片库",53,327,187,42,false,
                filtered?()->{data.reset();from=-1;change();}:host::refresh);
            cards.add(reset);
            if(second)cards.add(button(root,filtered?"调整筛选":"去在线观看",258,327,187,42,true,
                filtered?()->{from=filterIndex;filters(data.applied.clone());}:host::selectOnline));
            for(View item:cards)item.setOnKeyListener((v,k,e)->{
                if(e.getAction()!=ACTION_DOWN)return false;
                if(k==KEYCODE_DPAD_UP)focus(tools.get(filterIndex));
                if(k==KEYCODE_DPAD_LEFT)focus(reset);
                if(k==KEYCODE_DPAD_RIGHT)focus(cards.get(cards.size()-1));
                return k>=KEYCODE_DPAD_UP&&k<=KEYCODE_DPAD_RIGHT;
            });
        }else{
            int start=pos/PAGE*PAGE, end=Math.min(start+PAGE,rows.size());
            if(rows.size()<=COLS){
                backdrop=ui.shelfArtwork(ui.backdrop(root),rows.size()<=3,true);
                heading=ui.label(root,"",54,149,440,67,34,INK,true);
                line=ui.label(root,"",54,123,435,26,15,0xffffc8ac,false);
                watch=ui.label(root,"",54,217,472,27,17,INK,true);
                description=ui.label(root,"",54,246,460,42,15,0xffc6cad5,false);
                description.setMaxLines(2);
            }else{
                heading=ui.label(root,"",53,118,375,30,18,INK,true);
                watch=ui.label(root,"",434,118,322,30,14,MUTED,false);
                watch.setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
            }
            int infoY=backdrop==null?118:481;
            footer=ui.label(root,"",53,infoY,704,30,14,MUTED,false);
            footer.setVisibility(View.INVISIBLE);
            ui.label(root,rows.size()+" 部   "+(start/PAGE+1)+" / "+((rows.size()+13)/PAGE)+" 页",
                766,infoY,141,30,14,MUTED,false).setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
            for(int i=start;i<end;i++)card(root,i);
            select(pos);
        }
        if(enter)enter();
    }
    private void select(int index){
        pos=index;
        Show show=rows.get(pos);
        selected=show.key;
        Season s=show.latest();
        heading.setTextColor(show.pinnedAt()>0?PINNED:INK);
        if(backdrop!=null){
            ui.bindHeroTitle(heading,show.title,440,34);
            String tags=TextUtils.join(" · ",s.tags.subList(0,Math.min(3,s.tags.size())));
            String category=source(s.source)+(s.kind.isEmpty()?"":" · "+s.kind);
            line.setText(host.a.getString(R.string.tv_local_tags,s.mature?"18+  ·  ":"",category,tags.isEmpty()?"":"    /    "+tags));
            host.a.posters.art(backdrop,host.a.station,s,true);
        }else heading.setText(show.title);
        View tile=cards.get(index%PAGE);
        Runnable update=()->{
            if(index!=pos||cards.size()<=index%PAGE||cards.get(index%PAGE)!=tile||
                    index>=rows.size()||rows.get(index)!=show)return;
            Season current=show.latest();
            String at=ShelfProgress.position(current);
            String amount=ShelfProgress.total(show,current,host.knownTotal(current));
            if(at.isEmpty())at=ShelfProgress.season(current);
            if(backdrop!=null){
                watch.setText(ShelfProgress.join(at,amount));
                description.setText(current.description);
            }else{
                String position=ShelfProgress.join(at,amount);
                String withSource=ShelfProgress.join(position,source(current.source));
                watch.setText(watch.getPaint().measureText(withSource)<=ui.u(322)?withSource:position);
            }
            bars.get(index%PAGE).bind(current);
        };
        update.run();
        if(!tile.hasFocus())return;
        if(s.lastPlayed==0)host.prefetch(tile,show,true);
        else host.hydrate(show,()->{if(tile.hasFocus()&&tile.isAttachedToWindow())update.run();});
    }
    private boolean canResume(Show show){
        Season s=show.latest();
        Detail checked=host.continuation(show);
        return s.resumable()&&(checked==null||checked.continuation(s)>=0);
    }
    private void activate(int index,boolean shortcut){
        Show show=rows.get(index);
        from=-1;slot=index%PAGE;pos=index;selected=show.key;
        order.save(rows);
        host.open(show,shortcut&&canResume(show));
    }
    private void card(FrameLayout root,int index){
        boolean small=rows.size()<=COLS;
        int i=index%PAGE,x=51+125*(i%COLS),y=small?302:153+(i/COLS)*182;
        int width=108,height=151;
        Show show=rows.get(index);Season s=show.latest();
        FrameLayout tile=ui.put(root,new FrameLayout(host.a),x,y,width,height+25);
        // The image has its own focus ring. Some Android skins otherwise draw
        // a second rectangular highlight under the adjacent title as well.
        if(android.os.Build.VERSION.SDK_INT>=26)tile.setDefaultFocusHighlightEnabled(false);
        cards.add(tile);
        tile.setFocusable(true);tile.setClickable(true);
        tile.setContentDescription(show.title+(show.pinnedAt()>0?"，已置顶":"")+(LocalCatalog.mature(show)?"，18+":""));
        tile.setOnClickListener(v->activate(index,false));
        FrameLayout frame=ui.put(tile,new FrameLayout(host.a),0,0,width,height);
        TextView fallback=ui.headline(frame,show.title,6,(height-88)/2,width-12,88,16);
        fallback.setGravity(Gravity.CENTER);
        ImageView image=ui.put(frame,new ImageView(host.a),3,3,width-6,height-6);
        image.setBackground(ui.box(0,0,5));image.setClipToOutline(true);
        host.a.posters.bind(image,host.a.station,s.poster,fallback);
        if(LocalCatalog.mature(show)){
            TextView badge=ui.label(frame,"18+",width-42,7,35,19,13,INK,true);
            badge.setBackground(ui.box(0xdd441e27,0,4));badge.setGravity(Gravity.CENTER);
        }
        String metric="";
        if(LocalCatalog.COUNT.equals(data.order))metric=LocalCatalog.ready(show)+" 集";
        if(LocalCatalog.SPACE.equals(data.order)&&LocalCatalog.bytes(show)>0)
            metric=android.text.format.Formatter.formatFileSize(host.a,LocalCatalog.bytes(show));
        if(LocalCatalog.DOWNLOAD.equals(data.order)&&LocalCatalog.downloaded(show)>0)
            metric=LocalCatalog.dateLabel(LocalCatalog.downloaded(show),System.currentTimeMillis());
        if(!metric.isEmpty()){
            TextView tag=ui.label(frame,metric,width-87,height-30,81,21,13,INK,true);
            tag.setBackground(ui.box(0xba080a10,0,4));tag.setGravity(Gravity.CENTER);
        }
        boolean pinned=show.pinnedAt()>0;
        bars.add(new WatchBar(ui,frame,3,height-4,width-6,s));
        TextView title=ui.label(tile,show.title,2,height+1,width-4,23,14,pinned?PINNED:MUTED,false);
        ui.posterCard(frame);
        tile.setOnFocusChangeListener((v,f)->{
            ui.focusCard(frame,f);title.setTextColor(pinned?PINNED:f?INK:MUTED);
            if(f){from=-1;select(index);}
            else {press.cancel();host.prefetch(tile,show,false);}
        });
        remoteKeys(tile,(v,k,e)->{
            if(k==KEYCODE_DPAD_CENTER||k==KEYCODE_ENTER||k==KEYCODE_NUMPAD_ENTER||k==KEYCODE_SPACE){
                if(e.isCanceled()){press.cancel();return true;}
                if(e.getAction()==ACTION_DOWN){
                    if(e.getRepeatCount()==0)press.down(k,e.getEventTime(),canResume(show));
                    if(e.isLongPress())press.repeat(k);
                }else{
                    int gesture=press.up(k,e.getEventTime());
                    if(gesture!=ShelfSelection.Press.NONE&&v.hasFocus())activate(index,gesture==ShelfSelection.Press.LONG);
                }
                return true;
            }
            return e.getAction()==ACTION_DOWN&&move(index,k);
        });
        tile.setOnGenericMotionListener((v,e)->e.getAction()==MotionEvent.ACTION_SCROLL&&
            move(index,e.getAxisValue(MotionEvent.AXIS_VSCROLL)<0?KEYCODE_PAGE_DOWN:KEYCODE_PAGE_UP));
    }
    private boolean move(int i,int key){
        int n=rows.size(),next=i;
        switch(key){
            case KEYCODE_DPAD_UP:
                if(originTool>=0&&originTool<tools.size()&&(originTool==eye||i%PAGE<COLS)){focus(tools.get(originTool));return true;}
                if(i%PAGE<COLS){
                    int target=first+Math.round((tools.size()-first-1)*(i%COLS)/6f);
                    focus(tools.get(target));return true;
                }
                next=i-COLS;break;
            case KEYCODE_DPAD_DOWN:if(i-i%COLS+COLS<n)next=Math.min(i+COLS,n-1);break;
            case KEYCODE_DPAD_LEFT:next=Math.max(0,i-1);break;
            case KEYCODE_DPAD_RIGHT:next=Math.min(n-1,i+1);break;
            case KEYCODE_PAGE_UP:case KEYCODE_PAGE_DOWN:
                int start=(i/PAGE+(key==KEYCODE_PAGE_UP?-1:1))*PAGE;
                if(start>=0&&start<n)next=Math.min(start+slot,n-1);
                break;
            default:return false;
        }
        if(next!=i)originTool=-1;
        if(key!=KEYCODE_PAGE_UP&&key!=KEYCODE_PAGE_DOWN)slot=next%PAGE;
        if(i/PAGE==next/PAGE)focus(cards.get(next%PAGE));
        else{pos=next;selected=rows.get(next).key;from=-1;host.home();}
        return true;
    }

    private void blockPage(){
        page.setDescendantFocusability(ViewGroup.FOCUS_BLOCK_DESCENDANTS);
        page.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
    }
    private FrameLayout dialog(String title,int height,Runnable close){
        if(overlay==null||overlay.getParent()==null){
            blockPage();
            overlay=ui.layer(SCRIM);
        }
        overlay.removeAllViews();
        overlay.setOnClickListener(v->close.run());
        host.backAction(close);
        FrameLayout box=ui.put(overlay,new FrameLayout(host.a),96,(540-height)/2,768,height);
        box.setClickable(true);
        box.setBackground(ui.dialogSurface());
        ui.label(box,title,32,20,205,38,23,INK,true);
        ui.put(box,new View(host.a),32,69,704,1).setBackgroundColor(0x30ffffff);
        return box;
    }
    private interface Choice{void choose(String value);}
    private void picker(String title,List<String> values,String selected,int cursor,Choice choose){
        picker(title,values,selected,cursor,choose,host::home);
    }
    private void picker(String title,List<String> values,String selected,int cursor,Choice choose,Runnable close){
        List<String> labels=new ArrayList<>();
        boolean sources="来源".equals(title);
        for(String v:values)labels.add(v.isEmpty()?"全部":sources?source(v):v);
        String heading=(data.kind.isEmpty()?"本地片库":data.kind)+" · "+title;
        TagPicker picker=new TagPicker(host.a,overlay==null?page:overlay,heading,labels,cursor,
            index->choose.choose(values.get(index)),close);
        host.backAction(picker::back);
        picker.show();
    }
    private void sort(){
        blockPage();
        host.backAction(host::home);
        overlay=ui.layer(SCRIM);
        overlay.setOnClickListener(v->host.home());
        FrameLayout drawer=ui.put(overlay,new FrameLayout(host.a),642,0,318,540);
        drawer.setClickable(true);drawer.setBackground(ui.drawerSurface());
        TextView title=ui.label(drawer,"‹   片库排序",22,32,241,43,22,INK,true);
        title.setOnClickListener(v->host.home());
        ui.put(drawer,new View(host.a),24,88,244,1).setBackgroundColor(0x29ffffff);
        List<View> options=new ArrayList<>();
        for(int i=0;i<data.orders.size();i++){
            int index=i;String order=data.orders.get(i);
            boolean selected=order.equals(data.order);
            TextView item=button(drawer,order+(selected?"   ✓":""),23,111+i*62,245,52,selected,()->{
                if(!selected)data.order=order;
                this.order.clear();
                originTool=-1;host.home();slot=pos%PAGE;
            });
            options.add(item);
            item.setOnKeyListener((v,k,e)->{
                if(e.getAction()!=ACTION_DOWN)return false;
                if(k==KEYCODE_DPAD_LEFT)host.home();
                if(k==KEYCODE_DPAD_UP||k==KEYCODE_DPAD_DOWN)focus(options.get(Remote.move(index,k==KEYCODE_DPAD_UP?-1:1,options.size())));
                return k>=KEYCODE_DPAD_UP&&k<=KEYCODE_DPAD_RIGHT;
            });
        }
        ui.label(drawer,"确定应用    ·    返回取消",26,460,244,37,14,MUTED,false);
        focus(options.get(data.orders.indexOf(data.order)));
    }
    private String summary(String[] fields,boolean includeGroup){
        List<String> parts=new ArrayList<>();
        if(includeGroup){
            if(!data.kind.isEmpty())parts.add(data.kind);
            if(!data.tag.isEmpty())parts.add(data.tag);
        }
        for(int i=0;i<fields.length;i++)if(!fields[i].isEmpty())parts.add(i==0?source(fields[i]):fields[i]);
        return parts.isEmpty()?"全部条件":TextUtils.join(" · ",parts);
    }
    private void filters(String[] draft){filters(draft,0,-1);}
    private void filters(String[] draft,int rowFocus,int colFocus){
        List<List<String>> choices=Arrays.asList(data.sources.size()>1?data.sources:Collections.<String>emptyList(),
            Arrays.asList("看过","未看"),data.files);
        int bottom=90;
        for(List<String> options:choices)if(!options.isEmpty())bottom+=64;
        FrameLayout box=dialog("筛选本地片库",bottom+89,host::home);
        ui.label(box,(data.kind.isEmpty()?"全部分类":data.kind)+"  ·  "+(data.tag.isEmpty()?"全部题材":data.tag),204,23,371,35,15,MUTED,false);
        int count=0;
        for(Show show:Library.visibleShows(host.all,revealed()))if(data.match(show,draft))count++;
        ui.label(box,count+" 部",585,20,145,38,20,ACCENT,true).setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
        String[] names={"来源","观看状态","剧集状态"};
        List<List<View>> lines=new ArrayList<>();
        int[] marked=new int[4];
        for(int r=0;r<3;r++){
            if(choices.get(r).isEmpty())continue;
            final int field=r;
            int y=89+64*lines.size();
            ui.label(box,names[r],33,y,109,42,16,MUTED,false);
            List<View> line=new ArrayList<>();
            final int rowNumber=lines.size();
            lines.add(line);
            List<String> options=new ArrayList<>(choices.get(r));
            options.add(0,"");
            if(options.size()>6){
                String current=draft[r];
                line.add(button(box,current.isEmpty()?"全部来源  ›":source(current)+"  ›",143,y,218,42,true,
                    ()->picker("来源",options,current,Math.max(0,options.indexOf(current)),v->{
                        draft[field]=v;filters(draft);
                    },()->filters(draft))));
            }else for(int j=0;j<options.size();j++){
                String value=options.get(j);
                boolean checked=value.equals(draft[r]);
                int width=Math.min(139,594/options.size());
                String label=value.isEmpty()?"全部":r==0?source(value):value;
                if(checked)marked[lines.size()-1]=j;
                line.add(button(box,(checked?"✓ ":"")+label,143+j*width,y,width-4,42,checked,()->{
                    draft[field]=value;filters(draft,rowNumber,-1);
                }));
            }
        }
        ui.put(box,new View(host.a),32,bottom,704,1).setBackgroundColor(0x33ffffff);
        int y=bottom+20;
        ui.label(box,summary(draft,false),33,y,308,43,14,MUTED,false);
        List<View> actions=new ArrayList<>();
        int end=lines.size();
        actions.add(button(box,"取消",347,y,104,43,false,host::home));
        actions.add(button(box,"清除筛选",458,y,125,43,false,()->filters(new String[]{"","",""},end,1)));
        actions.add(button(box,"应用筛选",590,y,143,43,true,()->{data.applied=draft;change();}));
        lines.add(actions);marked[end]=2;
        for(int j=0;j<lines.size();j++)for(int i=0;i<lines.get(j).size();i++){
            final int r=j,c=i;
            RemoteSounds.menuItem(lines.get(j).get(i));
            lines.get(j).get(i).setOnKeyListener((v,k,e)->{
                if(e.getAction()!=ACTION_DOWN)return false;
                if(k==KEYCODE_DPAD_LEFT||k==KEYCODE_DPAD_RIGHT){
                    int x=c+(k==KEYCODE_DPAD_LEFT?-1:1);
                    if(x>=0&&x<lines.get(r).size())focus(lines.get(r).get(x));
                }else if(k==KEYCODE_DPAD_UP||k==KEYCODE_DPAD_DOWN){
                    int next=r+(k==KEYCODE_DPAD_UP?-1:1);
                    if(next>=0&&next<lines.size())focus(lines.get(next).get(marked[next]));
                }else return false;
                return true;
            });
        }
        focus(lines.get(rowFocus).get(colFocus>=0?colFocus:marked[rowFocus]));
    }
}
