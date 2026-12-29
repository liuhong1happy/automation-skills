// ops-remote-ui: macOS 键鼠事件模拟 helper（CoreGraphics CGEvent），与 system.input 同源并补充屏幕尺寸。
// 构建：clang -O2 -fobjc-arc -framework Foundation -framework ApplicationServices -o ops-input helper.m
// 命令：
//   status
//   request
//   move x y
//   click x y button clickCount
//   drag x y toX toY durationMs button
//   scroll dx dy [x y]
//   type intervalMs              （文本从 stdin 读取 UTF-8）
//   key keyCode modifiers        （modifiers 逗号分隔：cmd,shift,alt,ctrl）
// 需要「辅助功能（Accessibility）」TCC 权限才能投递事件；未授权时返回
// {"ok":false,"error":"accessibility_not_granted"}，不尝试绕过。

#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#import <ApplicationServices/ApplicationServices.h>

static void printJSON(NSDictionary *obj) {
  NSError *err = nil;
  NSData *data = [NSJSONSerialization dataWithJSONObject:obj options:0 error:&err];
  if (data) {
    fwrite(data.bytes, 1, data.length, stdout);
    fputc('\n', stdout);
  }
  fflush(stdout);
}

static int fail(NSString *code, NSString *message) {
  printJSON(@{@"ok": @NO, @"error": code ?: @"error", @"message": message ?: @""});
  return 1;
}

static NSString *argAt(int argc, char **argv, int index) {
  if (index >= argc) return nil;
  return [NSString stringWithUTF8String:argv[index]];
}

static void sleepMs(int ms) {
  if (ms > 0) usleep((useconds_t)ms * 1000);
}

static BOOL numberValue(NSString *raw, double *out) {
  if (!raw) return NO;
  NSScanner *scanner = [NSScanner scannerWithString:raw];
  double value = 0;
  if (![scanner scanDouble:&value] || !scanner.isAtEnd) return NO;
  if (isnan(value) || isinf(value)) return NO;
  *out = value;
  return YES;
}

static CGEventFlags parseFlags(NSString *mods) {
  CGEventFlags flags = 0;
  if (!mods || mods.length == 0) return 0;
  NSArray<NSString *> *parts = [mods componentsSeparatedByString:@","];
  for (NSString *part in parts) {
    NSString *m = [[part stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]] lowercaseString];
    if ([m isEqualToString:@"cmd"] || [m isEqualToString:@"command"] || [m isEqualToString:@"meta"]) {
      flags |= kCGEventFlagMaskCommand;
    } else if ([m isEqualToString:@"shift"]) {
      flags |= kCGEventFlagMaskShift;
    } else if ([m isEqualToString:@"alt"] || [m isEqualToString:@"option"]) {
      flags |= kCGEventFlagMaskAlternate;
    } else if ([m isEqualToString:@"ctrl"] || [m isEqualToString:@"control"]) {
      flags |= kCGEventFlagMaskControl;
    }
  }
  return flags;
}

static void postMouse(CGEventSourceRef source, CGEventType type, CGPoint point, CGMouseButton button, NSInteger clickState) {
  CGEventRef event = CGEventCreateMouseEvent(source, type, point, button);
  if (!event) return;
  if (clickState > 0) {
    CGEventSetIntegerValueField(event, kCGMouseEventClickState, clickState);
  }
  CGEventPost(kCGHIDEventTap, event);
  CFRelease(event);
}

static void postKey(CGEventSourceRef source, CGKeyCode keyCode, BOOL down, CGEventFlags flags) {
  CGEventRef event = CGEventCreateKeyboardEvent(source, keyCode, down);
  if (!event) return;
  if (flags) CGEventSetFlags(event, flags);
  CGEventPost(kCGHIDEventTap, event);
  CFRelease(event);
}

static void buttonTypes(NSString *button, CGMouseButton *outButton, CGEventType *downType, CGEventType *upType, CGEventType *dragType) {
  NSString *b = [button lowercaseString];
  if ([b isEqualToString:@"right"]) {
    *outButton = kCGMouseButtonRight;
    *downType = kCGEventRightMouseDown;
    *upType = kCGEventRightMouseUp;
    *dragType = kCGEventRightMouseDragged;
  } else if ([b isEqualToString:@"middle"]) {
    *outButton = kCGMouseButtonCenter;
    *downType = kCGEventOtherMouseDown;
    *upType = kCGEventOtherMouseUp;
    *dragType = kCGEventOtherMouseDragged;
  } else {
    *outButton = kCGMouseButtonLeft;
    *downType = kCGEventLeftMouseDown;
    *upType = kCGEventLeftMouseUp;
    *dragType = kCGEventLeftMouseDragged;
  }
}

int main(int argc, char **argv) {
  @autoreleasepool {
    if (argc < 2) {
      return fail(@"invalid_args", @"usage: ops-input <status|request|move|click|drag|scroll|type|key> ...");
    }
    NSString *cmd = [argAt(argc, argv, 1) lowercaseString];

    if ([cmd isEqualToString:@"status"]) {
      BOOL trusted = AXIsProcessTrusted();
      BOOL screen = CGPreflightScreenCaptureAccess();
      double sw = 0, sh = 0, scale = 0;
      @try {
        NSScreen *scr = [NSScreen mainScreen];
        if (scr) {
          sw = scr.frame.size.width;
          sh = scr.frame.size.height;
          scale = scr.backingScaleFactor;
        }
      } @catch (...) {}
      if (sw <= 0 || sh <= 0) {
        CGRect b = CGDisplayBounds(CGMainDisplayID());
        sw = b.size.width; sh = b.size.height;
      }
      printJSON(@{@"ok": @YES, @"platform": @"darwin", @"trusted": @(trusted), @"screenRecording": @(screen), @"screenWidth": @(sw), @"screenHeight": @(sh), @"backingScaleFactor": @(scale)});
      return 0;
    }

    if ([cmd isEqualToString:@"request"]) {
      NSDictionary *opts = @{(__bridge NSString *)kAXTrustedCheckOptionPrompt: @YES};
      BOOL trusted = AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)opts);
      printJSON(@{@"ok": @YES, @"platform": @"darwin", @"trusted": @(trusted), @"prompted": @YES});
      return 0;
    }

    if (!AXIsProcessTrusted()) {
      printJSON(@{
        @"ok": @NO,
        @"error": @"accessibility_not_granted",
        @"message": @"需要辅助功能（Accessibility）权限才能模拟键鼠输入；请在系统设置 → 隐私与安全性 → 辅助功能 中授权后重试"
      });
      return 3;
    }

    CGEventSourceRef source = CGEventSourceCreate(kCGEventSourceStateHIDSystemState);
    if (!source) return fail(@"event_source_failed", @"failed to create CGEventSource");

    if ([cmd isEqualToString:@"move"]) {
      double x = 0, y = 0;
      if (!numberValue(argAt(argc, argv, 2), &x) || !numberValue(argAt(argc, argv, 3), &y)) {
        CFRelease(source);
        return fail(@"invalid_args", @"move requires numeric x y");
      }
      postMouse(source, kCGEventMouseMoved, CGPointMake(x, y), kCGMouseButtonLeft, 0);
      usleep(20000);
      CFRelease(source);
      printJSON(@{@"ok": @YES, @"action": @"move", @"x": @(x), @"y": @(y)});
      return 0;
    }

    if ([cmd isEqualToString:@"click"]) {
      double x = 0, y = 0;
      if (!numberValue(argAt(argc, argv, 2), &x) || !numberValue(argAt(argc, argv, 3), &y)) {
        CFRelease(source);
        return fail(@"invalid_args", @"click requires numeric x y");
      }
      NSString *button = argAt(argc, argv, 4) ?: @"left";
      int clickCount = 1;
      NSString *ccRaw = argAt(argc, argv, 5);
      if (ccRaw) clickCount = MAX(1, MIN(3, [ccRaw intValue]));
      CGMouseButton btn;
      CGEventType downType, upType, dragType;
      buttonTypes(button, &btn, &downType, &upType, &dragType);
      CGPoint pt = CGPointMake(x, y);
      postMouse(source, kCGEventMouseMoved, pt, kCGMouseButtonLeft, 0);
      usleep(15000);
      for (int i = 1; i <= clickCount; i++) {
        postMouse(source, downType, pt, btn, i);
        usleep(25000);
        postMouse(source, upType, pt, btn, i);
        if (i < clickCount) usleep(70000);
      }
      usleep(15000);
      CFRelease(source);
      printJSON(@{@"ok": @YES, @"action": @"click", @"x": @(x), @"y": @(y), @"button": button, @"clickCount": @(clickCount)});
      return 0;
    }

    if ([cmd isEqualToString:@"drag"]) {
      double x = 0, y = 0, toX = 0, toY = 0;
      if (!numberValue(argAt(argc, argv, 2), &x) || !numberValue(argAt(argc, argv, 3), &y)
          || !numberValue(argAt(argc, argv, 4), &toX) || !numberValue(argAt(argc, argv, 5), &toY)) {
        CFRelease(source);
        return fail(@"invalid_args", @"drag requires numeric x y toX toY");
      }
      int durationMs = 500;
      NSString *durRaw = argAt(argc, argv, 6);
      if (durRaw) durationMs = MAX(50, MIN(10000, [durRaw intValue]));
      NSString *button = argAt(argc, argv, 7) ?: @"left";
      CGMouseButton btn;
      CGEventType downType, upType, dragType;
      buttonTypes(button, &btn, &downType, &upType, &dragType);
      CGPoint start = CGPointMake(x, y);
      postMouse(source, kCGEventMouseMoved, start, kCGMouseButtonLeft, 0);
      usleep(20000);
      postMouse(source, downType, start, btn, 1);
      usleep(30000);
      int steps = MAX(6, MIN(120, durationMs / 12));
      for (int i = 1; i <= steps; i++) {
        double t = (double)i / (double)steps;
        CGPoint pt = CGPointMake(x + (toX - x) * t, y + (toY - y) * t);
        postMouse(source, dragType, pt, btn, 1);
        sleepMs(MAX(1, durationMs / steps));
      }
      postMouse(source, upType, CGPointMake(toX, toY), btn, 1);
      usleep(20000);
      CFRelease(source);
      printJSON(@{@"ok": @YES, @"action": @"drag", @"x": @(x), @"y": @(y), @"toX": @(toX), @"toY": @(toY), @"durationMs": @(durationMs), @"button": button});
      return 0;
    }

    if ([cmd isEqualToString:@"scroll"]) {
      NSString *dxRaw = argAt(argc, argv, 2);
      NSString *dyRaw = argAt(argc, argv, 3);
      if (!dxRaw || !dyRaw) {
        CFRelease(source);
        return fail(@"invalid_args", @"scroll requires dx dy");
      }
      int32_t dx = (int32_t)[dxRaw intValue];
      int32_t dy = (int32_t)[dyRaw intValue];
      double x = 0, y = 0;
      BOOL moveFirst = numberValue(argAt(argc, argv, 4), &x) && numberValue(argAt(argc, argv, 5), &y);
      if (moveFirst) {
        postMouse(source, kCGEventMouseMoved, CGPointMake(x, y), kCGMouseButtonLeft, 0);
        usleep(15000);
      }
      CGEventRef event = CGEventCreateScrollWheelEvent(source, kCGScrollEventUnitPixel, 2, dy, dx);
      if (event) {
        CGEventPost(kCGHIDEventTap, event);
        CFRelease(event);
      }
      usleep(15000);
      CFRelease(source);
      printJSON(@{@"ok": @YES, @"action": @"scroll", @"dx": @(dx), @"dy": @(dy)});
      return 0;
    }

    if ([cmd isEqualToString:@"type"]) {
      int intervalMs = 8;
      NSString *intRaw = argAt(argc, argv, 2);
      if (intRaw) intervalMs = MAX(0, MIN(500, [intRaw intValue]));
      NSData *input = [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
      NSString *text = [[NSString alloc] initWithData:input encoding:NSUTF8StringEncoding];
      if (!text) {
        CFRelease(source);
        return fail(@"invalid_text", @"stdin is not valid UTF-8");
      }
      NSUInteger index = 0;
      NSUInteger typed = 0;
      while (index < text.length) {
        NSRange range = [text rangeOfComposedCharacterSequenceAtIndex:index];
        NSString *ch = [text substringWithRange:range];
        index = NSMaxRange(range);
        if ([ch isEqualToString:@"\n"] || [ch isEqualToString:@"\r"]) {
          postKey(source, 36, true, 0);
          usleep(15000);
          postKey(source, 36, false, 0);
        } else if ([ch isEqualToString:@"\t"]) {
          postKey(source, 48, true, 0);
          usleep(15000);
          postKey(source, 48, false, 0);
        } else {
          NSUInteger len = MIN(ch.length, 4);
          UniChar buf[4] = {0, 0, 0, 0};
          [ch getCharacters:buf range:NSMakeRange(0, len)];
          CGEventRef down = CGEventCreateKeyboardEvent(source, 0, true);
          if (down) {
            CGEventKeyboardSetUnicodeString(down, (UniCharCount)len, buf);
            CGEventPost(kCGHIDEventTap, down);
            CFRelease(down);
          }
          usleep(5000);
          CGEventRef up = CGEventCreateKeyboardEvent(source, 0, false);
          if (up) {
            CGEventKeyboardSetUnicodeString(up, (UniCharCount)len, buf);
            CGEventPost(kCGHIDEventTap, up);
            CFRelease(up);
          }
        }
        typed++;
        sleepMs(intervalMs);
      }
      CFRelease(source);
      printJSON(@{@"ok": @YES, @"action": @"type", @"characters": @(typed)});
      return 0;
    }

    if ([cmd isEqualToString:@"key"]) {
      NSString *codeRaw = argAt(argc, argv, 2);
      if (!codeRaw) {
        CFRelease(source);
        return fail(@"invalid_args", @"key requires keyCode");
      }
      int keyCode = [codeRaw intValue];
      if (keyCode < 0 || keyCode > 127) {
        CFRelease(source);
        return fail(@"invalid_args", @"keyCode must be 0..127");
      }
      CGEventFlags flags = parseFlags(argAt(argc, argv, 3));
      postKey(source, (CGKeyCode)keyCode, true, flags);
      usleep(20000);
      postKey(source, (CGKeyCode)keyCode, false, flags);
      usleep(15000);
      CFRelease(source);
      printJSON(@{@"ok": @YES, @"action": @"key", @"keyCode": @(keyCode), @"flags": @(flags)});
      return 0;
    }

    CFRelease(source);
    return fail(@"unknown_action", [NSString stringWithFormat:@"unknown action: %@", cmd]);
  }
}
