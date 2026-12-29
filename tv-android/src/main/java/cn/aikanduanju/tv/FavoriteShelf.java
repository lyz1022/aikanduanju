package cn.aikanduanju.tv;

import android.view.*;
import android.widget.*;
import java.util.*;
import static android.view.KeyEvent.*;
import static cn.aikanduanju.tv.Ui.*;

final class FavoriteShelf {
    private static final int PAGE=7;
    private final LibraryView host;
    private final MainActivity a;
    private final Ui ui;
    private final Queue<Runnable> pending=new ArrayDeque<>();
    private final Map<String,Integer> verifiedTotals=new HashMap<>();
    private List<Library.Show> items=Collections.emptyList();
    private FrameLayout body,rail,hero;
    private ImageView art;
    private View entry;
    private String selected="";
    private int index;
    private boolean reading;
    private boolean removing;
    private boolean hasUpdates;
    private int scope;
    private List<Library.Show> all=Collections.emptyList();
    private FrameLayout root;
    private View[] filters;
    private final ShelfSelection.Press press=new ShelfSelection.Press();
    private Remote.PageMemory pages=new Remote.PageMemory();

    FavoriteShelf(LibraryView host){this.host=host;a=host.a;ui=host.ui;}

    private String seasonKey(Library.Season season){
        return season.key()+"\n"+(season.seasonKnown?season.number:0);
    }
    private Library.Season artwork(Library.Season season){
        Library.Season local=FavoriteCatalog.local(host.account,host.localSeasons,season);
        return season.sameSeason(local)?local:null;
    }
    void rememberTotal(Library.Season season){
        if(!season.online||!FavoriteCatalog.supported(host.account,season))return;
        if(season.catalogTotal>0)verifiedTotals.put(seasonKey(season),season.catalogTotal);
        else verifiedTotals.remove(seasonKey(season));
    }

    interface Result {void done(List<Library.Show> rows,boolean ok);}
    // Serialize a quick Back → shelf read behind the in-flight change, even if
    // its originating screen has already disappeared. Never cache across users.
    void request(Library.Season change,boolean value,Result result){
        int generation=a.request();
        Station station=a.station;
        pending.add(()->a.io.execute(()->{
            List<Library.Show> rows=Collections.emptyList();
            boolean ok=false;
            int denial=0;
            try{
                if(change==null)rows=FavoriteCatalog.read(station,host.account);
                else FavoriteCatalog.write(station,host.account,change,value);
                ok=true;
            }catch(Station.Denied denied){denial=denied.code;}
            catch(Exception unavailable){ /* Keep the previous state unknown until retry. */ }
            List<Library.Show> fresh=rows;
            boolean success=ok;
            int status=denial;
            a.runOnUiThread(()->{
                pending.remove();
                if(station!=a.station||a.isDestroyed()||a.isFinishing()||a.io.isShutdown()){
                    pending.clear();return;
                }
                if(status==401){pending.clear();a.denied(station);return;}
                if(!pending.isEmpty())pending.element().run();
                if(change!=null){
                    if(success)host.favoritesChanged(change,value);
                    String failure=status==403?"当前成员无权修改这部剧的收藏":"未能确认收藏状态，请重新读取";
                    Toast.makeText(a,success?(value?"已加入收藏":"已取消收藏"):failure,Toast.LENGTH_SHORT).show();
                }
                if(a.current(generation))result.done(fresh,success);
            });
        }));
        if(pending.size()==1)pending.element().run();
    }

    void enter(){
        if(!reading)focus(entry);
    }
    void draw(FrameLayout root){
        this.root=root;removing=false;press.cancel();
        FrameLayout background=ui.backdrop(root);
        body=ui.put(root,new FrameLayout(a),0,76,960,464);
        ui.status(body,"正在读取收藏…",52,55,400,true);
        reading=true;
        host.hydrate(null,null);
        entry=null;rail=null;hero=null;art=null;
        host.top();
        View anchor=ui.stage.findFocus();
        request(null,false,(rows,ok)->{
            reading=false;
            boolean takeFocus=ui.stage.findFocus()==anchor&&ui.stage.getChildCount()==1;
            body.removeAllViews();
            items=rows;
            all=new ArrayList<>(rows);
            hasUpdates=false;
            if(host.account.updates)for(Library.Show item:rows)if(item.latest().hasUpdate){hasUpdates=true;break;}
            if(scope==4&&!hasUpdates)scope=0;
            if(!ok||rows.isEmpty()){
                if(ok)scope=0;
                entry=ui.emptyShelf(background,body,ok?R.drawable.favorite_stack:R.drawable.empty_screen,
                    ok?"还没有收藏的短剧":"暂时无法读取收藏",
                    ok?"在短剧详情页选择「☆ 收藏」，就能在这里找到它。":"请检查站点连接后重试。",
                    ok?"去在线观看":"重新读取",ok?host::selectOnline:host::repaint);
                entry.setOnKeyListener((v,k,e)->{
                    if(e.getAction()!=ACTION_DOWN||k!=KEYCODE_DPAD_UP)return false;
                    host.top();return true;
                });
                if(takeFocus)focus(entry);
                return;
            }
            index=FavoriteCatalog.restore(items,selected,index);
            pages=new Remote.PageMemory();
            for(Library.Show show:items){
                host.project(show);
                Library.Season season=show.latest();
                Integer total=verifiedTotals.get(seasonKey(season));
                if(season.catalogTotal==0&&total!=null)season.catalogTotal=total;
            }
            art=ui.shelfArtwork(background,items.size()<=3,false);
            hero=ui.put(body,new FrameLayout(a),0,0,960,241);
            rail=ui.put(body,new FrameLayout(a),0,241,960,211);
            applyFilter(scope,takeFocus);
        });
    }

    private void applyFilter(int target,boolean takeFocus){
        if(scope!=target){a.menuChanged();selected="";index=0;}
        scope=target;
        pages=new Remote.PageMemory();
        items=FavoriteCatalog.filter(all,scope,hasUpdates);
        index=FavoriteCatalog.restore(items,selected,index);
        if(!items.isEmpty()){page(takeFocus);return;}
        hero.removeAllViews();rail.removeAllViews();a.posters.cancel(art);art.setImageDrawable(null);
        ui.label(hero,"暂无「"+FavoriteCatalog.SCOPES[scope]+"」的短剧",52,82,600,60,28,INK,true);
        tabs();
        entry=ui.button(rail,"查看全部收藏",52,15,185,44,false,()->applyFilter(0,true));
        entry.setOnKeyListener((v,k,e)->{
            if(k!=KEYCODE_DPAD_UP)return false;
            if(e.getAction()==ACTION_DOWN)focus(filters[scope]);
            return true;
        });
        if(takeFocus)focus(filters[scope]);
    }
    private void tabs(){
        filters=new View[hasUpdates?5:4];
        ui.label(hero,"我的收藏",52,194,121,36,21,INK,true);
        for(int i=0;i<filters.length;i++){
            final int n=i;
            TextView item=ui.button(hero,FavoriteCatalog.SCOPES[i],175+95*i,195,89,34,false,()->applyFilter(n,true));
            filters[i]=item;
            RemoteSounds.menuItem(item);
            View.OnFocusChangeListener style=(v,f)->{
                ui.pill(item,f,n==scope,MUTED,17);
            };
            item.setOnFocusChangeListener(style);style.onFocusChange(item,false);
            item.setOnKeyListener((v,k,e)->{
                if(k<KEYCODE_DPAD_UP||k>KEYCODE_DPAD_RIGHT)return false;
                if(e.getAction()==ACTION_DOWN){
                    if(k==KEYCODE_DPAD_UP)host.top();
                    else if(k==KEYCODE_DPAD_DOWN){if(n==scope)focus(entry);else applyFilter(n,true);}
                    else focus(filters[Remote.move(n,k==KEYCODE_DPAD_RIGHT?1:-1,filters.length)]);
                }
                return true;
            });
        }
    }
    private void remove(Library.Show show,View card){
        if(removing)return;
        TvDialog.keep(a,root,card,"取消收藏？","《"+show.title+"》"+ShelfProgress.season(show.latest()),"取消收藏",()->{
            removing=true;
            request(show.latest(),false,(ignored,ok)->{
                removing=false;
                if(!ok)return;
                boolean inShelf=body.findFocus()!=null;
                all.remove(show);
                if(hasUpdates&&FavoriteCatalog.filter(all,4,true).isEmpty()){hasUpdates=false;if(scope==4)scope=0;}
                if(all.isEmpty()){scope=0;host.repaint();}
                else applyFilter(scope,inShelf);
            });
        });
    }

    private void lead(WatchBar bar,ImageView picture,TextView placeholder){
        hero.removeAllViews();
        Library.Show show=items.get(index);
        selected=show.key;
        Library.Season s=show.latest();
        Library.Season local=artwork(s);
        a.posters.art(art,a.station,local!=null&&(!local.wide.isEmpty()||s.poster.isEmpty())?local:s,true);
        ui.label(hero,host.account.sources.get(s.source),52,19,440,26,16,0xffffd7aa,true);
        ui.heroTitle(hero,show.title,51,48,496,85,37);
        TextView caption=ui.label(hero,"",52,141,530,29,17,INK,true);
        TextView hint=ui.label(hero,"确定查看详情",52,171,480,22,14,MUTED,false);
        tabs();
        if(items.size()>1){
            TextView count=ui.label(hero,(index+1)+" / "+items.size(),798,200,110,28,15,INK,true);
            count.setGravity(Gravity.CENTER);
            count.setBackground(ui.box(0xc0101217,0,14));
        }
        View card=entry;
        Runnable bind=()->{
            if(entry!=card||items.get(index)!=show)return;
            String meta=ShelfProgress.summary(show,s,host.knownTotal(s));
            caption.setText(meta);
            hint.setText("确定查看详情    ·    长按确定取消收藏");
            if(meta.isEmpty())caption.setText(s.hasUpdate&&host.account.updates?"有更新":"");
            card.setContentDescription(show.title+" "+meta+"  确定查看详情");
            bar.bind(s);
        };
        bind.run();
        String oldPoster=s.poster;
        if(card.hasFocus())host.hydrate(show,()->{
            if(!card.hasFocus()||!card.isAttachedToWindow())return;
            bind.run();
            if(oldPoster.isEmpty()&&!s.poster.isEmpty()){
                a.posters.bind(picture,a.station,s.poster,placeholder);
                a.posters.art(art,a.station,s,true);
            }
        });
    }

    private void page(boolean takeFocus){
        int first=index/PAGE*PAGE,limit=Math.min(items.size(),first+PAGE);
        int old=rail.getDescendantFocusability();
        rail.setDescendantFocusability(ViewGroup.FOCUS_BLOCK_DESCENDANTS);
        rail.removeAllViews();
        View[] cards=new View[limit-first];
        WatchBar[] bars=new WatchBar[limit-first];
        ImageView[] images=new ImageView[limit-first];
        TextView[] placeholders=new TextView[limit-first];
        for(int i=first;i<limit;i++){
            int slot=i,x=52+(i-first)*125;
            Library.Show show=items.get(i);
            Library.Season s=show.latest(),local=artwork(s);
            FrameLayout card=ui.put(rail,new FrameLayout(a),x,4,106,149);
            cards[i-first]=card;
            ui.posterCard(card);
            TextView placeholder=ui.headline(card,show.title,6,22,94,88,16);
            placeholder.setGravity(Gravity.CENTER);
            ImageView picture=ui.put(card,new ImageView(a),0,0,106,149);
            images[i-first]=picture;placeholders[i-first]=placeholder;
            a.posters.bind(picture,a.station,s.poster.isEmpty()&&local!=null?local.poster:s.poster,placeholder);
            if(items.size()>1)ui.seasonBadge(card,s,106);
            if(s.hasUpdate&&host.account.updates){
                TextView badge=ui.label(card,"有更新",6,116,56,21,14,INK,true);
                badge.setGravity(Gravity.CENTER);badge.setBackground(ui.box(CTA,0,5));
            }
            WatchBar bar=bars[i-first]=new WatchBar(ui,card,2,144,102,s);
            TextView name=ui.label(rail,show.title,x,160,108,24,14,MUTED,false);
            card.setFocusable(true);
            card.setContentDescription(show.title+" "+host.account.sources.get(s.source)+" "+ShelfProgress.summary(show,s,host.knownTotal(s)));
            card.setOnClickListener(v->{index=slot;selected=show.key;host.open(show,false);});
            card.setOnFocusChangeListener((v,f)->{
                ui.focusCard(card,f);
                name.setTextColor(f?INK:MUTED);
                if(f){index=slot;entry=card;lead(bar,picture,placeholder);}else press.cancel();
            });
            card.setOnKeyListener((v,key,e)->{
                if(key==KEYCODE_DPAD_CENTER||key==KEYCODE_ENTER||key==KEYCODE_NUMPAD_ENTER||key==KEYCODE_SPACE){
                    if(e.isCanceled()){press.cancel();return true;}
                    if(e.getAction()==ACTION_DOWN){
                        if(e.getRepeatCount()==0)press.down(key,e.getEventTime(),true);
                        if(e.isLongPress())press.repeat(key);
                    }else{
                        int action=press.up(key,e.getEventTime());
                        if(action==ShelfSelection.Press.LONG)remove(show,card);
                        else if(action==ShelfSelection.Press.SHORT)card.performClick();
                    }
                    return true;
                }
                if(e.getAction()!=ACTION_DOWN)return false;
                int next;
                switch(key){
                    case KEYCODE_DPAD_UP:focus(filters[scope]);return true;
                    case KEYCODE_DPAD_DOWN:return true;
                    case KEYCODE_DPAD_LEFT:case KEYCODE_DPAD_RIGHT:
                        next=Remote.move(slot,key==KEYCODE_DPAD_LEFT?-1:1,items.size());break;
                    case KEYCODE_PAGE_UP:case KEYCODE_PAGE_DOWN:
                        next=pages.move(slot,key==KEYCODE_PAGE_UP?-1:1,items.size(),PAGE);break;
                    default:return false;
                }
                if(next/PAGE!=slot/PAGE){index=next;page(true);}
                else if(next!=slot)focus(cards[next-first]);
                return true;
            });
            if(index==i)entry=card;
        }
        rail.setDescendantFocusability(old);
        if(takeFocus)focus(entry);else lead(bars[index-first],images[index-first],placeholders[index-first]);
    }
}
