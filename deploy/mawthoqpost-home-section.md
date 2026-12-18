# قسم «موثوق AI» في الصفحة الرئيسية لموثوق بوست

الملف: `artifacts/mawthoq/src/pages/home.tsx` في مشروع Replit «MawthoqPost».
يُضاف القسم بعد سطر `<Service marketplaceIsEmpty={marketplaceIsEmpty} />` مباشرة، قبل `<QA />`.
يستعمل فقط `Card` و`CardContent` و`Button` و`ArrowUpRight` و`useLang` المستوردة أصلًا في الملف، فلا يحتاج استيرادًا جديدًا.

```tsx
      <section className="px-4 py-6 md:px-8" aria-label={lang === "ar" ? "موثوق AI" : "Mawthoq AI"}>
        <Card className="mx-auto max-w-6xl overflow-hidden border-0 bg-[#0d1030] text-white">
          <CardContent className="flex flex-col gap-5 p-6 sm:flex-row sm:items-center sm:justify-between sm:p-8">
            <div className="space-y-2">
              <span className="inline-block rounded-full bg-white/10 px-3 py-1 text-xs font-bold text-blue-200">
                {lang === "ar" ? "جديد من عائلة موثوق" : "New from the Mawthoq family"}
              </span>
              <h2 className="text-xl font-bold md:text-2xl">
                {lang === "ar" ? "حين يسأل عملاؤك ChatGPT، هل يذكر اسمك؟" : "When your customers ask ChatGPT, does it name you?"}
              </h2>
              <p className="max-w-2xl text-sm leading-relaxed text-white/75 md:text-base">
                {lang === "ar"
                  ? "«موثوق AI» يقيس ظهور علامتك في إجابات ChatGPT وGemini وجوجل، ثم يرفعه بمقالات على مواقع شبكتنا. ابدأ بفحص مجاني خلال دقائق."
                  : "Mawthoq AI measures how often ChatGPT, Gemini and Google name your brand, then raises it with articles across our network. Start with a free check."}
              </p>
            </div>
            <Button asChild className="min-h-11 shrink-0 bg-white text-[#0d1030] hover:bg-white/90">
              <a
                href={`https://mawthoqai.com/${lang === "ar" ? "" : "en"}?utm_source=mawthoqpost&utm_medium=home_section`}
                target="_blank"
                rel="noopener"
                data-testid="link-home-mawthoqai"
              >
                {lang === "ar" ? "افحص ظهورك مجانًا" : "Check your visibility free"}
                <ArrowUpRight className={`ms-2 h-4 w-4 ${lang === "ar" ? "rotate-[-90deg]" : ""}`} aria-hidden="true" />
              </a>
            </Button>
          </CardContent>
        </Card>
      </section>
```

بعد التعديل: البناء ثم Publish مع باقي نشر اليوم (بقرار عبدالله: النشر النهائي مرة واحدة).
