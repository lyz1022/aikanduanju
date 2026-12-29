package cn.aikanduanju.tv;

import android.text.*;
import android.view.*;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.*;
import java.util.*;

import static android.view.KeyEvent.*;
import static cn.aikanduanju.tv.Ui.*;

// A filtered row always commits its original index. Different platforms may share a display name.
final class TagPicker {
    interface Pick { void choose(int index); }
    private static final int PAGE=20,COLS=5;
    private final MainActivity a;
    private final FrameLayout owner;
    private final Ui ui;
    private final String title;
    private final List<String> labels;
    private final List<Integer> matches=new ArrayList<>();
    private final int selected;
    private final Pick accept;
    private final Runnable cancel;
    private FrameLayout cover,grid;
    private TextView lookup,clear;
    private EditText input;
    private int priorFocus,priorAccess,at;
    private Remote.PageMemory pages;
    private final List<View> cells=new ArrayList<>();
    private TextView prev,next;

    TagPicker(MainActivity a,FrameLayout parent,String title,List<String> labels,int selectedOriginalIndex,
              Pick chooseOriginalIndex,Runnable cancel){
        this.a=a;ui=a.ui;owner=parent;this.title=title;
        this.labels=new ArrayList<>(labels);selected=selectedOriginalIndex;accept=chooseOriginalIndex;this.cancel=cancel;
    }

    void show(){
        priorFocus=owner.getDescendantFocusability();priorAccess=owner.getImportantForAccessibility();
        owner.setDescendantFocusability(ViewGroup.FOCUS_BLOCK_DESCENDANTS);
        owner.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
        cover=ui.layer(SCRIM);
        cover.setOnClickListener(v->back());
        FrameLayout box=ui.put(cover,new FrameLayout(a),94,74,772,392);
        box.setClickable(true);box.setBackground(ui.dialogSurface());
        ui.label(box,title,30,17,345,39,22,INK,true);
        clear=ui.button(box,"清空",384,17,82,40,false,this::clearQuery);
        RemoteSounds.menuItem(clear);
        clear.setOnKeyListener((v,k,e)->{
            if(k<KEYCODE_DPAD_UP||k>KEYCODE_DPAD_RIGHT)return false;
            if(e.getAction()==ACTION_DOWN){
                if(k==KEYCODE_DPAD_RIGHT)focus(lookup);
                else if(k==KEYCODE_DPAD_DOWN)select(at);
            }
            return true;
        });
        lookup=ui.button(box,"",474,17,266,40,false,this::edit);
        RemoteSounds.menuItem(lookup);
        lookup.setOnKeyListener((v,k,e)->{
            if(k<KEYCODE_DPAD_UP||k>KEYCODE_DPAD_RIGHT)return false;
            if(e.getAction()==ACTION_DOWN){
                if(k==KEYCODE_DPAD_DOWN&&!cells.isEmpty())select(at);
                if(k==KEYCODE_DPAD_LEFT&&clear.getVisibility()==View.VISIBLE)focus(clear);
            }
            return true;
        });
        input=a.text(box,17,"输入名称查找",false,EditorInfo.IME_ACTION_SEARCH);
        FrameLayout.LayoutParams params=(FrameLayout.LayoutParams)input.getLayoutParams();
        params.width=ui.u(266);params.height=ui.u(40);params.leftMargin=ui.u(474);input.setLayoutParams(params);
        input.setInputType(InputType.TYPE_CLASS_TEXT);
        input.setFilters(new InputFilter[]{new InputFilter.LengthFilter(20)});
        input.setVisibility(View.GONE);
        input.addTextChangedListener(new TextWatcher(){
            public void beforeTextChanged(CharSequence s,int start,int count,int after){}
            public void onTextChanged(CharSequence s,int start,int before,int count){}
            public void afterTextChanged(Editable text){if(cover!=null)filter(text.toString());}
        });
        input.setOnEditorActionListener((v,action,e)->{if(e==null||e.getAction()==ACTION_UP)finishEdit(true);return true;});
        input.setOnKeyListener((v,k,e)->{
            if(k!=KEYCODE_DPAD_DOWN&&k!=KEYCODE_DPAD_CENTER&&k!=KEYCODE_ENTER&&k!=KEYCODE_NUMPAD_ENTER)return false;
            if(e.getAction()==ACTION_UP&&!e.isCanceled())finishEdit(true);
            return true;
        });
        ui.put(box,new View(a),31,72,710,1).setBackgroundColor(0x27ffffff);
        grid=ui.put(box,new FrameLayout(a),26,87,720,295);
        filter("");select(at);
    }
    private void edit(){
        lookup.setVisibility(View.INVISIBLE);
        input.setVisibility(View.VISIBLE);focus(input);input.setSelection(input.length());
        InputMethodManager keyboard=a.getSystemService(InputMethodManager.class);
        if(keyboard!=null)keyboard.showSoftInput(input,InputMethodManager.SHOW_IMPLICIT);
    }
    private void finishEdit(boolean goToGrid){
        if(cover==null)return;
        a.dismissKeyboard(input);input.setVisibility(View.GONE);
        lookup.setVisibility(View.VISIBLE);
        if(goToGrid)select(at);else focus(lookup);
    }
    private void clearQuery(){
        input.setText("");finishEdit(true);
    }
    void back(){
        if(cover==null)return;
        if(input.length()>0){clearQuery();return;}
        if(input.getVisibility()==View.VISIBLE){finishEdit(false);return;}
        dismiss();cancel.run();
    }
    void dismiss(){
        if(cover==null)return;
        a.dismissKeyboard(input);
        ui.stage.removeView(cover);cover=null;
        owner.setDescendantFocusability(priorFocus);
        owner.setImportantForAccessibility(priorAccess);
    }
    private void filter(String text){
        pages=new Remote.PageMemory();
        String q=text.trim().toLowerCase(Locale.ROOT);
        lookup.setText(q.isEmpty()?"按名称查找":text);
        clear.setVisibility(text.isEmpty()?View.GONE:View.VISIBLE);
        matches.clear();
        for(int i=0;i<labels.size();i++)if(labels.get(i).toLowerCase(Locale.ROOT).contains(q))matches.add(i);
        at=q.isEmpty()?Math.max(0,Math.min(selected,matches.size()-1)):0;
        draw();
    }
    private void select(int index){
        if(matches.isEmpty()){focus(lookup);return;}
        if(index<0||index>=matches.size())return;
        int old=at;at=index;
        if(old/PAGE!=at/PAGE)draw();
        focus(cells.get(at%PAGE));
    }
    private boolean page(int k){
        if(k!=KEYCODE_PAGE_UP&&k!=KEYCODE_PAGE_DOWN)return false;
        select(pages.move(at,k==KEYCODE_PAGE_UP?-1:1,matches.size(),PAGE));return true;
    }
    private TextView arrow(int start,int count,boolean forward,boolean enabled){
        int x=forward?593:465;
        TextView t=ui.button(grid,forward?"下一页  ›":"‹  上一页",x,239,121,40,false,
            ()->select(pages.move(at,forward?1:-1,matches.size(),PAGE)));
        t.setFocusable(enabled);t.setEnabled(enabled);t.setAlpha(enabled?1f:.35f);
        RemoteSounds.menuItem(t);
        t.setOnKeyListener((v,k,e)->{
            if(e.getAction()!=ACTION_DOWN)return false;
            if(page(k))return true;
            if(k==KEYCODE_DPAD_UP)select(forward?start+count-1:start+Math.max(0,count-COLS));
            if(k==KEYCODE_DPAD_LEFT&&prev.isEnabled())focus(prev);
            if(k==KEYCODE_DPAD_RIGHT&&next.isEnabled())focus(next);
            return k>=KEYCODE_DPAD_UP&&k<=KEYCODE_DPAD_RIGHT;
        });
        return t;
    }
    private void draw(){
        grid.removeAllViews();cells.clear();prev=next=null;
        int size=matches.size(),start=at/PAGE*PAGE,count=Math.min(PAGE,size-start),pages=(size+PAGE-1)/PAGE;
        if(count==0){
            ui.label(grid,labels.isEmpty()?"暂无选项":"未找到匹配项，按返回清空搜索词",0,84,720,45,18,MUTED,false).setGravity(Gravity.CENTER);
            return;
        }
        for(int i=0;i<count;i++){
            final int n=start+i,original=matches.get(n);
            boolean marked=original==selected;
            TextView t=ui.button(grid,(marked?"✓  ":"")+labels.get(original),4+i%COLS*144,5+i/COLS*56,135,46,false,()->{
                if(cover!=null){dismiss();accept.choose(original);}
            });
            t.setOnFocusChangeListener((v,f)->{
                if(f)at=n;
                t.setTextColor(f?BG:marked?ACCENT:INK);
                t.setBackground(ui.box(f?INK:marked?0x36fa6147:0x10ffffff,0,6));
            });
            t.getOnFocusChangeListener().onFocusChange(t,false);
            t.setOnKeyListener((v,k,e)->{
                if(e.getAction()!=ACTION_DOWN)return false;
                if(page(k))return true;
                if(k==KEYCODE_DPAD_LEFT)select(n-1);
                else if(k==KEYCODE_DPAD_RIGHT)select(n+1);
                else if(k==KEYCODE_DPAD_UP){if(n-start<COLS)focus(lookup);else select(n-COLS);}
                else if(k==KEYCODE_DPAD_DOWN){
                    if(n-n%COLS+COLS<start+count)select(Math.min(n+COLS,start+count-1));
                    else if(next!=null)focus(next.isEnabled()?next:prev);
                }else return false;
                return true;
            });
            cells.add(t);
            RemoteSounds.menuItem(t);
        }
        ui.label(grid,(at/PAGE+1)+" / "+pages+" 页    ·    共 "+size+" 项",6,239,390,40,15,MUTED,false);
        if(pages>1){
            prev=arrow(start,count,false,start>0);
            next=arrow(start,count,true,start+count<size);
        }
    }
}
