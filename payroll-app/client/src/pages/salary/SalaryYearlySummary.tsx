import { TrendingUp, Calendar } from 'lucide-react';

interface YearlySummary {
  total: number;
  classTotal: number;
  hourlyTotal: number;
  allowanceTotal: number;
  adjustmentTotal: number;
  monthCount: number;
}

interface Props {
  selectedYear: number;
  summary: YearlySummary;
}

export default function SalaryYearlySummary({ selectedYear, summary }: Props) {
  return (
    <div className="bg-white border border-gray-200 rounded-xl shadow-sm p-4 mb-4">
      <div className="flex items-center gap-2 mb-2">
        <TrendingUp size={20} className="text-blue-600" />
        <span className="font-bold text-gray-700">{selectedYear}年 年間サマリー</span>
      </div>
      <div className="text-3xl font-bold text-gray-900 tabular-nums mb-3">
        ¥{summary.total.toLocaleString()}
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
        <div className="bg-gray-50 rounded-lg p-2">
          <div className="text-gray-500">授業給</div>
          <div className="font-bold text-gray-900 tabular-nums">
            ¥{summary.classTotal.toLocaleString()}
          </div>
        </div>
        <div className="bg-gray-50 rounded-lg p-2">
          <div className="text-gray-500">規定外</div>
          <div className="font-bold text-gray-900 tabular-nums">
            ¥{summary.hourlyTotal.toLocaleString()}
          </div>
        </div>
        <div className="bg-gray-50 rounded-lg p-2">
          <div className="text-gray-500">手当</div>
          <div className="font-bold text-gray-900 tabular-nums">
            ¥{summary.allowanceTotal.toLocaleString()}
          </div>
        </div>
        <div className="bg-gray-50 rounded-lg p-2">
          <div className="text-gray-500">調整</div>
          <div className={`font-bold ${summary.adjustmentTotal >= 0 ? '' : 'text-red-600'}`}>
            {summary.adjustmentTotal >= 0 ? '+' : ''}¥{summary.adjustmentTotal.toLocaleString()}
          </div>
        </div>
      </div>
      <div className="mt-2 text-xs text-gray-500 flex items-center gap-1">
        <Calendar size={12} />
        {summary.monthCount}ヶ月分のデータ
      </div>
    </div>
  );
}
